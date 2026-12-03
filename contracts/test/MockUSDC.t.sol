// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";

contract MockUSDCTest is Test {
    MockUSDC internal usdc;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        usdc = new MockUSDC();
    }

    function test_metadata() public view {
        assertEq(usdc.decimals(), 6);
        assertEq(usdc.symbol(), "tUSDC");
        assertEq(usdc.name(), "Zelto Test USD Coin");
    }

    function test_anyoneCanMintUpToCap() public {
        vm.prank(alice);
        usdc.mint(bob, usdc.MAX_MINT());
        assertEq(usdc.balanceOf(bob), usdc.MAX_MINT());
    }

    function test_revertWhen_mintAboveCap() public {
        uint256 tooMuch = usdc.MAX_MINT() + 1;
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.MintTooLarge.selector, tooMuch));
        usdc.mint(alice, tooMuch);
    }

    function test_revertWhen_deployedOnElysiumMainnet() public {
        vm.chainId(99901);
        vm.expectRevert(MockUSDC.MainnetDeployment.selector);
        new MockUSDC();
    }

    function testFuzz_transfer(uint256 mintAmt, uint256 sendAmt) public {
        mintAmt = bound(mintAmt, 0, usdc.MAX_MINT());
        sendAmt = bound(sendAmt, 0, mintAmt);
        usdc.mint(alice, mintAmt);
        vm.prank(alice);
        usdc.transfer(bob, sendAmt);
        assertEq(usdc.balanceOf(alice), mintAmt - sendAmt);
        assertEq(usdc.balanceOf(bob), sendAmt);
        assertEq(usdc.totalSupply(), mintAmt);
    }
}
