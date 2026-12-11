// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IReloadEscrow} from "./interfaces/IReloadEscrow.sol";

/// @title ReloadEscrow
/// @notice Holds a card reload's USDC with exactly two exits:
///   - fill:   the filler confirms the card was loaded before the deadline -> amount + supplier cost to `settlement`, fee to
///             `feeRecipient` (the FeeSplitter);
///   - refund: anyone, at or after the deadline, if not filled -> amount + cost + fee back to the account that opened it.
/// Both destinations are immutable, so no admin function can change where an open order's funds go.
/// Caps, fee and timeout change only after a 48 h delay. Pausing stops new orders only.
/// `open` takes the account's signed maximum (`maxTotal`, normally the quoted total): a cost or fee change made after
/// the quote makes the order revert instead of taking more than the account agreed to.
contract ReloadEscrow is IReloadEscrow, AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant FILLER_ROLE = keccak256("FILLER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    uint64 public constant CONFIG_DELAY = 48 hours;
    uint64 public constant MIN_TIMEOUT = 5 minutes;
    uint64 public constant MAX_TIMEOUT = 1 days;
    uint16 public constant MAX_FEE_BPS = 1_000;
    uint16 public constant MAX_COST_BPS = 1_000;
    uint128 public constant MAX_COST_FLAT = 100e6;
    uint256 internal constant BPS = 10_000;

    enum Status {
        None,
        Open,
        Filled,
        Refunded
    }

    /// @dev Amounts in USDC base units (6 decimals). Day totals count `amount`, not cost or fee.
    ///   cost = ceil(amount * costBps / 10_000) + costFlat: the card supplier's charge, passed through to settlement.
    ///   fee  = ceil(amount * feeBps / 10_000): Zelto's margin, to the FeeSplitter.
    struct Config {
        uint128 minReload;
        uint128 perReload;
        uint128 perAccountDay;
        uint128 globalDay;
        uint64 timeout;
        uint16 feeBps;
        uint16 costBps;
        uint128 costFlat;
    }

    /// @dev `day` is the UTC day of `open` (block.timestamp / 1 days), used to give the allowance back on refund.
    struct Order {
        address account;
        uint64 deadline;
        uint24 day;
        Status status;
        uint128 amount;
        uint128 fee;
        uint128 cost;
        bytes32 cardRef;
        bytes32 orderRef;
    }

    event ConfigProposed(Config config, uint64 eta);
    event ConfigUpdated(Config config);
    event ConfigCancelled();

    error ZeroAddress();
    error InvalidConfig();
    error ZeroRef();
    error InvalidFirstId();
    error AmountOutOfRange(uint256 amount, uint256 min, uint256 max);
    error AccountDayCapExceeded(uint256 total, uint256 cap);
    error GlobalDayCapExceeded(uint256 total, uint256 cap);
    error TotalAboveMax(uint256 total, uint256 maxTotal);
    error OrderRefUsed(bytes32 orderRef);
    error NotOpen(uint256 id);
    error DeadlinePassed(uint256 id);
    error DeadlineNotReached(uint256 id);
    error NoPendingConfig();
    error ConfigDelayNotElapsed(uint64 eta);

    IERC20 public immutable usdc;
    address public immutable settlement;
    address public immutable feeRecipient;

    Config internal _config;
    Config internal _pending;
    uint64 internal _pendingEta; // 0 = nothing pending

    /// @notice The id the next order gets. Starts at the constructor's firstId (>= 1, so id 0 is never an order). A
    /// redeployed escrow starts at the old escrow's nextId, so order ids stay unique across escrows.
    uint256 public nextId;
    /// @notice Sum of amount + cost + fee over open orders. Equals this contract's USDC balance (barring donations).
    uint256 public openTotal;

    mapping(uint256 id => Order) internal _orders;
    mapping(address account => mapping(uint256 day => uint256)) public accountDayTotal;
    mapping(uint256 day => uint256) public globalDayTotal;
    mapping(address account => mapping(bytes32 orderRef => bool)) public orderRefUsed;

    constructor(
        IERC20 usdc_,
        address settlement_,
        address feeRecipient_,
        address admin,
        Config memory initial,
        uint256 firstId
    ) {
        if (
            address(usdc_) == address(0) || settlement_ == address(0) || feeRecipient_ == address(0)
                || admin == address(0)
        ) revert ZeroAddress();
        if (firstId == 0) revert InvalidFirstId();
        _validate(initial);
        usdc = usdc_;
        settlement = settlement_;
        feeRecipient = feeRecipient_;
        _config = initial;
        nextId = firstId;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        emit ConfigUpdated(initial);
    }

    // ------------------------------------------------------------------ orders

    /// @inheritdoc IReloadEscrow
    function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef)
        external
        whenNotPaused
        nonReentrant
        returns (uint256 id)
    {
        if (cardRef == bytes32(0) || orderRef == bytes32(0)) revert ZeroRef();
        Config memory c = _config;
        if (amount < c.minReload || amount > c.perReload) {
            revert AmountOutOfRange(amount, c.minReload, c.perReload);
        }
        if (orderRefUsed[msg.sender][orderRef]) revert OrderRefUsed(orderRef);

        uint256 day = block.timestamp / 1 days;
        uint256 accountTotal = accountDayTotal[msg.sender][day] + amount;
        if (accountTotal > c.perAccountDay) revert AccountDayCapExceeded(accountTotal, c.perAccountDay);
        uint256 globalTotal = globalDayTotal[day] + amount;
        if (globalTotal > c.globalDay) revert GlobalDayCapExceeded(globalTotal, c.globalDay);

        uint256 fee = _fee(amount, c.feeBps);
        uint256 cost = _cost(amount, c);
        // The account's signed maximum: a config change after the quote cannot make this order take more.
        if (amount + cost + fee > maxTotal) revert TotalAboveMax(amount + cost + fee, maxTotal);
        uint64 deadline = uint64(block.timestamp) + c.timeout;

        id = nextId++;
        accountDayTotal[msg.sender][day] = accountTotal;
        globalDayTotal[day] = globalTotal;
        orderRefUsed[msg.sender][orderRef] = true;
        openTotal += amount + cost + fee;
        // amount <= perReload (uint128); fee, cost <= amount / 10 + $100; day fits uint24 for the next ~45,000 years.
        _orders[id] = Order({
            account: msg.sender,
            deadline: deadline,
            day: uint24(day),
            status: Status.Open,
            amount: uint128(amount),
            fee: uint128(fee),
            cost: uint128(cost),
            cardRef: cardRef,
            orderRef: orderRef
        });
        emit ReloadOpened(id, msg.sender, cardRef, amount, cost, fee, deadline);

        usdc.safeTransferFrom(msg.sender, address(this), amount + cost + fee);
    }

    /// @inheritdoc IReloadEscrow
    function fill(uint256 id, bytes32 providerRefHash) external onlyRole(FILLER_ROLE) nonReentrant {
        if (providerRefHash == bytes32(0)) revert ZeroRef();
        Order storage o = _orders[id];
        if (o.status != Status.Open) revert NotOpen(id);
        if (block.timestamp >= o.deadline) revert DeadlinePassed(id);

        o.status = Status.Filled;
        uint256 toSettlement = uint256(o.amount) + o.cost;
        uint256 fee = o.fee;
        openTotal -= toSettlement + fee;
        emit ReloadFilled(id, providerRefHash);

        usdc.safeTransfer(settlement, toSettlement);
        if (fee != 0) usdc.safeTransfer(feeRecipient, fee);
    }

    /// @inheritdoc IReloadEscrow
    function refund(uint256 id) external nonReentrant {
        Order storage o = _orders[id];
        if (o.status != Status.Open) revert NotOpen(id);
        if (block.timestamp < o.deadline) revert DeadlineNotReached(id);

        o.status = Status.Refunded;
        address account = o.account;
        uint256 amount = o.amount;
        uint256 total = amount + o.cost + o.fee;
        uint256 day = o.day;
        openTotal -= total;
        // A refunded reload gives its day allowance back, so a supplier outage does not use up the user's cap.
        accountDayTotal[account][day] -= amount;
        globalDayTotal[day] -= amount;
        emit ReloadRefunded(id);

        usdc.safeTransfer(account, total);
    }

    // ------------------------------------------------------------------ config (48 h delay)

    function proposeConfig(Config calldata c) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _validate(c);
        uint64 eta = uint64(block.timestamp) + CONFIG_DELAY;
        _pending = c;
        _pendingEta = eta;
        emit ConfigProposed(c, eta);
    }

    /// @notice Anyone may apply a proposed config once the delay has passed; the admin can cancel it before then.
    function executeConfig() external {
        uint64 eta = _pendingEta;
        if (eta == 0) revert NoPendingConfig();
        if (block.timestamp < eta) revert ConfigDelayNotElapsed(eta);
        _config = _pending;
        delete _pending;
        _pendingEta = 0;
        emit ConfigUpdated(_config);
    }

    function cancelConfig() external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_pendingEta == 0) revert NoPendingConfig();
        delete _pending;
        _pendingEta = 0;
        emit ConfigCancelled();
    }

    // ------------------------------------------------------------------ pause (stops `open` only)

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IReloadEscrow
    function caps() external view returns (uint256 perReload, uint256 perAccountDay, uint256 globalDay, uint64 timeout) {
        Config memory c = _config;
        return (c.perReload, c.perAccountDay, c.globalDay, c.timeout);
    }

    function config() external view returns (Config memory) {
        return _config;
    }

    function pendingConfig() external view returns (Config memory config_, uint64 eta) {
        return (_pending, _pendingEta);
    }

    function orders(uint256 id) external view returns (Order memory) {
        return _orders[id];
    }

    /// @notice Fee for `amount` at the current rate, rounded up.
    function quoteFee(uint256 amount) external view returns (uint256) {
        return _fee(amount, _config.feeBps);
    }

    /// @notice Supplier cost for `amount` at the current rates (rounded up), and the total `open` pulls.
    function quote(uint256 amount) external view returns (uint256 cost, uint256 fee, uint256 total) {
        Config memory c = _config;
        cost = _cost(amount, c);
        fee = _fee(amount, c.feeBps);
        total = amount + cost + fee;
    }

    // ------------------------------------------------------------------ internal

    function _fee(uint256 amount, uint16 feeBps) internal pure returns (uint256) {
        return Math.mulDiv(amount, feeBps, BPS, Math.Rounding.Ceil);
    }

    function _cost(uint256 amount, Config memory c) internal pure returns (uint256) {
        return Math.mulDiv(amount, c.costBps, BPS, Math.Rounding.Ceil) + c.costFlat;
    }

    function _validate(Config memory c) internal pure {
        if (
            c.minReload == 0 || c.minReload > c.perReload || c.perReload > c.perAccountDay
                || c.perAccountDay > c.globalDay || c.timeout < MIN_TIMEOUT || c.timeout > MAX_TIMEOUT
                || c.feeBps > MAX_FEE_BPS || c.costBps > MAX_COST_BPS || c.costFlat > MAX_COST_FLAT
        ) revert InvalidConfig();
    }
}
