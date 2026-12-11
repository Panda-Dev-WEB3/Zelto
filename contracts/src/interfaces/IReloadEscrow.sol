// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Backend spec §3.2: USDC for a card reload waits here until it is filled (paid to settlement) or
/// refunded in full to the account after the deadline. There is no third exit.
interface IReloadEscrow {
    event ReloadOpened(
        uint256 indexed id,
        address indexed account,
        bytes32 indexed cardRef,
        uint256 amount,
        uint256 cost,
        uint256 fee,
        uint64 deadline
    );
    event ReloadFilled(uint256 indexed id, bytes32 providerRefHash);
    event ReloadRefunded(uint256 indexed id);

    /// @notice Pulls amount + cost + fee USDC from msg.sender (cost: supplier charge to settlement; fee: Zelto margin).
    /// Reverts with TotalAboveMax if amount + cost + fee at the current config exceeds `maxTotal`, the most the
    /// account agreed to pay (normally `quote(amount).total`). `cardRef = keccak256(cardId, account, salt)`.
    function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) external returns (uint256 id);

    /// @notice FILLER role only, before the deadline.
    function fill(uint256 id, bytes32 providerRefHash) external;

    /// @notice Anyone, at or after the deadline, if not filled.
    function refund(uint256 id) external;

    function caps() external view returns (uint256 perReload, uint256 perAccountDay, uint256 globalDay, uint64 timeout);
}
