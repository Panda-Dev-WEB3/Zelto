// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockUSDC
/// @notice Test-only 6-decimal stand-in for USDC on testnets and local forks. Anyone can mint.
/// @dev Refuses to deploy on Elysium mainnet so it can never be mistaken for real USDC there.
contract MockUSDC is ERC20 {
    uint256 internal constant ELYSIUM_MAINNET = 99901;
    /// @notice Cap per mint call, so a typo cannot create absurd balances.
    uint256 public constant MAX_MINT = 1_000_000e6;

    error MainnetDeployment();
    error MintTooLarge(uint256 amount);

    constructor() ERC20("Zelto Test USD Coin", "tUSDC") {
        if (block.chainid == ELYSIUM_MAINNET) revert MainnetDeployment();
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        if (amount > MAX_MINT) revert MintTooLarge(amount);
        _mint(to, amount);
    }
}
