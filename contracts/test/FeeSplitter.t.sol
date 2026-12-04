// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FeeSplitter} from "../src/FeeSplitter.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";

contract FeeSplitterTest is Test {
    MockUSDC internal usdc;
    FeeSplitter internal splitter;
    address internal cashback = makeAddr("cashback");
    address internal treasury = makeAddr("treasury");
    address internal staking = makeAddr("staking");
    address internal burnRouter = makeAddr("burnRouter");

    function setUp() public {
        usdc = new MockUSDC();
        splitter = new FeeSplitter(IERC20(address(usdc)), cashback, treasury, staking, burnRouter);
    }

    function test_constructor_setsRecipients() public view {
        assertEq(address(splitter.usdc()), address(usdc));
        assertEq(splitter.cashback(), cashback);
        assertEq(splitter.treasury(), treasury);
        assertEq(splitter.staking(), staking);
        assertEq(splitter.burnRouter(), burnRouter);
        assertEq(
            splitter.CASHBACK_BPS() + splitter.TREASURY_BPS() + splitter.STAKING_BPS() + splitter.BURN_BPS(), 10_000
        );
    }

    function test_constructor_revertsOnZeroAddress() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(FeeSplitter.ZeroAddress.selector);
        new FeeSplitter(IERC20(address(0)), cashback, treasury, staking, burnRouter);
        vm.expectRevert(FeeSplitter.ZeroAddress.selector);
        new FeeSplitter(u, address(0), treasury, staking, burnRouter);
        vm.expectRevert(FeeSplitter.ZeroAddress.selector);
        new FeeSplitter(u, cashback, address(0), staking, burnRouter);
        vm.expectRevert(FeeSplitter.ZeroAddress.selector);
        new FeeSplitter(u, cashback, treasury, address(0), burnRouter);
        vm.expectRevert(FeeSplitter.ZeroAddress.selector);
        new FeeSplitter(u, cashback, treasury, staking, address(0));
    }

    function test_distribute_splits80_10_5_5() public {
        usdc.mint(address(splitter), 1_000e6);
        vm.expectEmit(address(splitter));
        emit FeeSplitter.Distributed(1_000e6, 800e6, 100e6, 50e6, 50e6);
        vm.prank(makeAddr("anyone"));
        uint256 total = splitter.distribute();
        assertEq(total, 1_000e6);
        assertEq(usdc.balanceOf(cashback), 800e6);
        assertEq(usdc.balanceOf(treasury), 100e6);
        assertEq(usdc.balanceOf(staking), 50e6);
        assertEq(usdc.balanceOf(burnRouter), 50e6);
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    function test_distribute_dustGoesToCashback() public {
        usdc.mint(address(splitter), 19); // 10% = 1.9 -> 1, 5% = 0.95 -> 0
        splitter.distribute();
        assertEq(usdc.balanceOf(treasury), 1);
        assertEq(usdc.balanceOf(staking), 0);
        assertEq(usdc.balanceOf(burnRouter), 0);
        assertEq(usdc.balanceOf(cashback), 18);
    }

    function test_distribute_revertsWhenEmpty() public {
        vm.expectRevert(FeeSplitter.NothingToDistribute.selector);
        splitter.distribute();
    }

    function testFuzz_distribute_conservesAndRespectsShares(uint256 amount) public {
        amount = bound(amount, 1, 1_000_000e6);
        usdc.mint(address(splitter), amount);
        splitter.distribute();
        uint256 c = usdc.balanceOf(cashback);
        uint256 t = usdc.balanceOf(treasury);
        uint256 s = usdc.balanceOf(staking);
        uint256 b = usdc.balanceOf(burnRouter);
        assertEq(c + t + s + b, amount);
        assertEq(t, amount * 1_000 / 10_000);
        assertEq(s, amount * 500 / 10_000);
        assertEq(b, amount * 500 / 10_000);
        assertGe(c, amount * 8_000 / 10_000);
        assertLe(c, amount * 8_000 / 10_000 + 3);
    }
}
