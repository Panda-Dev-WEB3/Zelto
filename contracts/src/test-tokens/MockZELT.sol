// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockZELT
/// @notice Test-only stand-in for the launchpad's $ZELT on testnets and forks (18 decimals, burnable, open mint).
/// @dev Refuses to deploy on Elysium mainnet: the real token comes from the launchpad.
contract MockZELT is ERC20 {
    uint256 internal constant ELYSIUM_MAINNET = 99901;
    uint256 public constant MAX_MINT = 10_000_000e18;

    error MainnetDeployment();
    error MintTooLarge(uint256 amount);

    constructor() ERC20("Zelto Test ZELT", "tZELT") {
        if (block.chainid == ELYSIUM_MAINNET) revert MainnetDeployment();
    }

    function mint(address to, uint256 amount) external {
        if (amount > MAX_MINT) revert MintTooLarge(amount);
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}
