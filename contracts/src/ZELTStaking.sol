// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title ZELTStaking
/// @notice $ZELT staking for tier perks (backend spec §3.7). Staking pays no fee share.
///   - $ZELT comes from a bonding-curve launchpad. This contract is deployed before the launch; the admin sets the
///     token address once. Until then staking is closed and every tier is 0.
///   - One position per account: an amount and a lock end between 30 days and 4 years ahead. Adding or extending
///     never shortens the lock. Tokens unlock at the lock end.
///   - `tierOf` (0-3) counts only while the position is locked. Thresholds change only after a 48 h delay.
///   - The 5% USDC fee share that FeeSplitter sends here funds tier perks; it can only be forwarded to the
///     CashbackDistributor, where tier-boosted cashback is paid.
/// @dev Stakes count the amount actually received, so fee-on-transfer tokens cannot inflate positions.
contract ZELTStaking is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant MIN_LOCK = 30 days;
    uint64 public constant MAX_LOCK = 4 * 365 days;
    uint64 public constant CONFIG_DELAY = 48 hours;

    struct Position {
        uint128 amount;
        uint64 lockedUntil;
    }

    /// @dev Minimum locked ZELT (token base units) for tiers 1, 2 and 3.
    struct Tiers {
        uint128 tier1;
        uint128 tier2;
        uint128 tier3;
    }

    IERC20 public immutable usdc;
    address public immutable cashbackDistributor;
    IERC20 public zelt;

    uint256 public totalStaked;
    mapping(address account => Position) internal _positions;

    Tiers internal _tiers;
    Tiers internal _pendingTiers;
    uint64 internal _pendingEta;

    event ZeltSet(address zelt);
    event Staked(address indexed account, uint256 added, uint256 amount, uint64 lockedUntil);
    event Withdrawn(address indexed account, uint256 amount);
    event TiersProposed(Tiers tiers, uint64 eta);
    event TiersUpdated(Tiers tiers);
    event TiersCancelled();
    event PerkFundsForwarded(uint256 amount);

    error ZeroAddress();
    error InvalidToken();
    error ZeltAlreadySet();
    error ZeltNotSet();
    error InvalidLock(uint64 lockedUntil);
    error LockShortened();
    error NothingToStake();
    error StillLocked(uint64 lockedUntil);
    error InsufficientStake();
    error InvalidTiers();
    error NoPendingTiers();
    error TiersDelayNotElapsed(uint64 eta);
    error NothingToForward();

    constructor(IERC20 usdc_, address cashbackDistributor_, address admin, Tiers memory initial) {
        if (address(usdc_) == address(0) || cashbackDistributor_ == address(0) || admin == address(0)) {
            revert ZeroAddress();
        }
        _validate(initial);
        usdc = usdc_;
        cashbackDistributor = cashbackDistributor_;
        _tiers = initial;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        emit TiersUpdated(initial);
    }

    /// @notice Sets the launchpad's ZELT token. Once only.
    function setZelt(IERC20 token) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(zelt) != address(0)) revert ZeltAlreadySet();
        if (address(token) == address(0) || address(token) == address(usdc)) revert InvalidToken();
        zelt = token;
        emit ZeltSet(address(token));
    }

    // ------------------------------------------------------------------ positions

    /// @notice Adds `amount` (may be 0 to only extend) and sets the lock end to `lockedUntil`.
    function stake(uint256 amount, uint64 lockedUntil) external nonReentrant {
        IERC20 token = zelt;
        if (address(token) == address(0)) revert ZeltNotSet();
        Position storage p = _positions[msg.sender];
        if (amount == 0 && (p.amount == 0 || lockedUntil == p.lockedUntil)) revert NothingToStake();
        if (lockedUntil < p.lockedUntil) revert LockShortened();
        if (lockedUntil < block.timestamp + MIN_LOCK || lockedUntil > block.timestamp + MAX_LOCK) {
            revert InvalidLock(lockedUntil);
        }

        uint256 received;
        if (amount != 0) {
            uint256 before = token.balanceOf(address(this));
            token.safeTransferFrom(msg.sender, address(this), amount);
            received = token.balanceOf(address(this)) - before;
            p.amount += uint128(received);
            totalStaked += received;
        }
        p.lockedUntil = lockedUntil;
        emit Staked(msg.sender, received, p.amount, lockedUntil);
    }

    function withdraw(uint256 amount) external nonReentrant {
        Position storage p = _positions[msg.sender];
        if (block.timestamp < p.lockedUntil) revert StillLocked(p.lockedUntil);
        if (amount == 0 || amount > p.amount) revert InsufficientStake();
        p.amount -= uint128(amount);
        totalStaked -= amount;
        emit Withdrawn(msg.sender, amount);
        zelt.safeTransfer(msg.sender, amount);
    }

    /// @notice 0-3; 0 if ZELT is not set or the position is not locked.
    function tierOf(address account) external view returns (uint8) {
        Position memory p = _positions[account];
        if (block.timestamp >= p.lockedUntil) return 0; // also covers "no position" and "ZELT not set"
        Tiers memory t = _tiers;
        if (p.amount >= t.tier3) return 3;
        if (p.amount >= t.tier2) return 2;
        if (p.amount >= t.tier1) return 1;
        return 0;
    }

    // ------------------------------------------------------------------ perk funds

    /// @notice Sends this contract's USDC (the 5% perk share) to the CashbackDistributor. Anyone may call.
    function forwardPerkFunds() external {
        uint256 amount = usdc.balanceOf(address(this));
        if (amount == 0) revert NothingToForward();
        emit PerkFundsForwarded(amount);
        usdc.safeTransfer(cashbackDistributor, amount);
    }

    // ------------------------------------------------------------------ tier thresholds (48 h delay)

    function proposeTiers(Tiers calldata t) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _validate(t);
        uint64 eta = uint64(block.timestamp) + CONFIG_DELAY;
        _pendingTiers = t;
        _pendingEta = eta;
        emit TiersProposed(t, eta);
    }

    function executeTiers() external {
        uint64 eta = _pendingEta;
        if (eta == 0) revert NoPendingTiers();
        if (block.timestamp < eta) revert TiersDelayNotElapsed(eta);
        _tiers = _pendingTiers;
        delete _pendingTiers;
        _pendingEta = 0;
        emit TiersUpdated(_tiers);
    }

    function cancelTiers() external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_pendingEta == 0) revert NoPendingTiers();
        delete _pendingTiers;
        _pendingEta = 0;
        emit TiersCancelled();
    }

    // ------------------------------------------------------------------ views

    function positions(address account) external view returns (Position memory) {
        return _positions[account];
    }

    function tiers() external view returns (Tiers memory) {
        return _tiers;
    }

    function pendingTiers() external view returns (Tiers memory tiers_, uint64 eta) {
        return (_pendingTiers, _pendingEta);
    }

    function _validate(Tiers memory t) internal pure {
        if (t.tier1 == 0 || t.tier1 > t.tier2 || t.tier2 > t.tier3) revert InvalidTiers();
    }
}
