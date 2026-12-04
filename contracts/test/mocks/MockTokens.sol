// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Launchpad-style token stand-in with an open mint (tests only).
contract MockToken is ERC20 {
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Token with a public `burn(uint256)`, like ERC20Burnable.
contract MockBurnableToken is MockToken {
    constructor() MockToken("Burnable ZELT", "bZELT") {}

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}

/// @notice Token that takes a 1% fee on every transfer (some launchpad tokens tax transfers).
contract MockFeeToken is MockToken {
    constructor() MockToken("Taxed ZELT", "tZELT") {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0xFEE), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}
