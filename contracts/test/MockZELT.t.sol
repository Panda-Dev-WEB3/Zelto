// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockZELT} from "../src/test-tokens/MockZELT.sol";

contract MockZELTTest is Test {
    function test_mintBurnAndCap() public {
        MockZELT z = new MockZELT();
        assertEq(z.decimals(), 18);
        z.mint(address(this), 5e18);
        z.burn(2e18);
        assertEq(z.balanceOf(address(this)), 3e18);
        assertEq(z.totalSupply(), 3e18);
        uint256 tooMuch = z.MAX_MINT() + 1;
        vm.expectRevert(abi.encodeWithSelector(MockZELT.MintTooLarge.selector, tooMuch));
        z.mint(address(this), tooMuch);
    }

    function test_refusesElysiumMainnet() public {
        vm.chainId(99901);
        vm.expectRevert(MockZELT.MainnetDeployment.selector);
        new MockZELT();
    }
}
