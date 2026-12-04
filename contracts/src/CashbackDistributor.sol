// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CashbackDistributor
/// @notice Weekly USDC cashback by Merkle root (backend spec §3.5).
///   - The publisher posts (epoch, root, total). `total` must fit in the pool not already owed to earlier epochs,
///     so the pool can never be overdrawn.
///   - The root becomes claimable after a 24 h challenge window. In that window the admin (multisig) can veto it,
///     never edit it; the publisher may then post a corrected root for the same epoch.
///   - Anyone may submit a claim; the USDC always goes to the account in the leaf. One claim per (epoch, account),
///     and an epoch never pays out more than its posted total, even if its leaves add up to more.
///   - 180 days after an epoch opens, anyone may expire it; the unclaimed rest returns to the pool for later epochs.
/// Funding arrives as plain USDC transfers (FeeSplitter's 80%, ZELTStaking's forwarded perk funds).
contract CashbackDistributor is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant PUBLISHER_ROLE = keccak256("PUBLISHER_ROLE");
    uint64 public constant CHALLENGE_WINDOW = 24 hours;
    uint64 public constant CLAIM_PERIOD = 180 days;

    enum Status {
        None,
        Posted,
        Vetoed,
        Expired
    }

    struct Epoch {
        bytes32 root;
        uint128 total;
        uint128 claimed;
        uint64 claimableAt;
        Status status;
    }

    IERC20 public immutable usdc;

    /// @notice Highest epoch number posted so far; new epochs must be greater.
    uint256 public lastEpoch;
    /// @notice USDC owed to posted, non-expired epochs (sum of total - claimed).
    uint256 public reserved;

    mapping(uint256 epoch => Epoch) internal _epochs;
    mapping(uint256 epoch => mapping(address account => bool)) public hasClaimed;

    event EpochPosted(uint256 indexed epoch, bytes32 root, uint256 total, uint64 claimableAt);
    event EpochVetoed(uint256 indexed epoch);
    event Claimed(uint256 indexed epoch, address indexed account, uint256 amount);
    event EpochExpired(uint256 indexed epoch, uint256 released);

    error ZeroAddress();
    error InvalidRoot();
    error EpochNotIncreasing(uint256 epoch, uint256 lastEpoch);
    error EpochNotOpen(uint256 epoch);
    error InsufficientPool(uint256 total, uint256 available);
    error NotVetoable(uint256 epoch);
    error NotClaimable(uint256 epoch);
    error AlreadyClaimed(uint256 epoch, address account);
    error InvalidProof();
    error ExceedsEpochTotal(uint256 epoch);
    error NotExpirable(uint256 epoch);

    constructor(IERC20 usdc_, address admin, address publisher) {
        if (address(usdc_) == address(0) || admin == address(0) || publisher == address(0)) revert ZeroAddress();
        usdc = usdc_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PUBLISHER_ROLE, publisher);
    }

    function post(uint256 epoch, bytes32 root, uint256 total) external onlyRole(PUBLISHER_ROLE) {
        if (root == bytes32(0) || total == 0) revert InvalidRoot();
        Epoch storage e = _epochs[epoch];
        if (e.status == Status.None) {
            if (epoch <= lastEpoch) revert EpochNotIncreasing(epoch, lastEpoch);
            lastEpoch = epoch;
        } else if (e.status != Status.Vetoed) {
            revert EpochNotOpen(epoch);
        }
        uint256 avail = available();
        if (total > avail) revert InsufficientPool(total, avail);

        reserved += total;
        uint64 claimableAt = uint64(block.timestamp) + CHALLENGE_WINDOW;
        // total <= USDC balance, far below 2^128.
        _epochs[epoch] = Epoch({
            root: root,
            total: uint128(total),
            claimed: 0,
            claimableAt: claimableAt,
            status: Status.Posted
        });
        emit EpochPosted(epoch, root, total, claimableAt);
    }

    function veto(uint256 epoch) external onlyRole(DEFAULT_ADMIN_ROLE) {
        Epoch storage e = _epochs[epoch];
        if (e.status != Status.Posted || block.timestamp >= e.claimableAt) revert NotVetoable(epoch);
        e.status = Status.Vetoed;
        reserved -= e.total;
        emit EpochVetoed(epoch);
    }

    function claim(uint256 epoch, address account, uint256 amount, bytes32[] calldata proof) external nonReentrant {
        Epoch storage e = _epochs[epoch];
        if (
            e.status != Status.Posted || block.timestamp < e.claimableAt
                || block.timestamp >= uint256(e.claimableAt) + CLAIM_PERIOD
        ) revert NotClaimable(epoch);
        if (hasClaimed[epoch][account]) revert AlreadyClaimed(epoch, account);
        if (!MerkleProof.verifyCalldata(proof, e.root, leaf(epoch, account, amount))) revert InvalidProof();
        if (uint256(e.claimed) + amount > e.total) revert ExceedsEpochTotal(epoch);

        hasClaimed[epoch][account] = true;
        e.claimed += uint128(amount);
        reserved -= amount;
        emit Claimed(epoch, account, amount);

        usdc.safeTransfer(account, amount);
    }

    function expire(uint256 epoch) external {
        Epoch storage e = _epochs[epoch];
        if (e.status != Status.Posted || block.timestamp < uint256(e.claimableAt) + CLAIM_PERIOD) {
            revert NotExpirable(epoch);
        }
        uint256 released = e.total - e.claimed;
        e.status = Status.Expired;
        reserved -= released;
        emit EpochExpired(epoch, released);
    }

    // ------------------------------------------------------------------ views

    function epochs(uint256 epoch) external view returns (Epoch memory) {
        return _epochs[epoch];
    }

    /// @notice USDC not owed to any posted epoch: the most the next epoch may distribute.
    function available() public view returns (uint256) {
        uint256 balance = usdc.balanceOf(address(this));
        return balance > reserved ? balance - reserved : 0;
    }

    /// @notice Merkle leaf for a claim (OpenZeppelin double-hash format; the epoch prevents cross-epoch replay).
    function leaf(uint256 epoch, address account, uint256 amount) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(epoch, account, amount))));
    }
}
