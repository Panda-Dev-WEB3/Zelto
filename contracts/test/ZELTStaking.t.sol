// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ZELTStaking} from "../src/ZELTStaking.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";
import {MockFeeToken, MockToken} from "./mocks/MockTokens.sol";

contract ZELTStakingTest is Test {
    MockUSDC internal usdc;
    MockToken internal zelt;
    ZELTStaking internal staking;
    address internal admin = makeAddr("admin");
    address internal distributor = makeAddr("distributor");
    address internal alice = makeAddr("alice");
    address internal stranger = makeAddr("stranger");

    uint256 internal constant START = 1_764_806_400;

    function _tiers() internal pure returns (ZELTStaking.Tiers memory) {
        return ZELTStaking.Tiers({tier1: 1_000e18, tier2: 10_000e18, tier3: 100_000e18});
    }

    function setUp() public {
        vm.warp(START);
        usdc = new MockUSDC();
        zelt = new MockToken("ZELT", "ZELT");
        staking = new ZELTStaking(IERC20(address(usdc)), distributor, admin, _tiers());
        vm.prank(admin);
        staking.setZelt(IERC20(address(zelt)));
        zelt.mint(alice, 1_000_000e18);
        vm.prank(alice);
        zelt.approve(address(staking), type(uint256).max);
    }

    function _stake(uint256 amount, uint256 lockFor) internal {
        vm.prank(alice);
        staking.stake(amount, uint64(block.timestamp + lockFor));
    }

    // ---------------------------------------------------------------- deploy / token

    function test_constructor() public view {
        assertEq(address(staking.usdc()), address(usdc));
        assertEq(staking.cashbackDistributor(), distributor);
        assertTrue(staking.hasRole(staking.DEFAULT_ADMIN_ROLE(), admin));
        assertEq(staking.tiers().tier2, 10_000e18);
    }

    function test_constructor_revertsOnZero() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(ZELTStaking.ZeroAddress.selector);
        new ZELTStaking(IERC20(address(0)), distributor, admin, _tiers());
        vm.expectRevert(ZELTStaking.ZeroAddress.selector);
        new ZELTStaking(u, address(0), admin, _tiers());
        vm.expectRevert(ZELTStaking.ZeroAddress.selector);
        new ZELTStaking(u, distributor, address(0), _tiers());
    }

    function test_constructor_revertsOnInvalidTiers() public {
        ZELTStaking.Tiers memory t = _tiers();
        t.tier1 = 0;
        vm.expectRevert(ZELTStaking.InvalidTiers.selector);
        new ZELTStaking(IERC20(address(usdc)), distributor, admin, t);
    }

    function test_setZelt_onceOnlyAdminNotUsdc() public {
        ZELTStaking fresh = new ZELTStaking(IERC20(address(usdc)), distributor, admin, _tiers());
        bytes32 role = fresh.DEFAULT_ADMIN_ROLE();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role));
        fresh.setZelt(IERC20(address(zelt)));

        vm.startPrank(admin);
        vm.expectRevert(ZELTStaking.InvalidToken.selector);
        fresh.setZelt(IERC20(address(0)));
        vm.expectRevert(ZELTStaking.InvalidToken.selector);
        fresh.setZelt(IERC20(address(usdc)));
        vm.expectEmit(address(fresh));
        emit ZELTStaking.ZeltSet(address(zelt));
        fresh.setZelt(IERC20(address(zelt)));
        vm.expectRevert(ZELTStaking.ZeltAlreadySet.selector);
        fresh.setZelt(IERC20(address(zelt)));
        vm.stopPrank();
    }

    function test_beforeZeltSet_stakingClosedAndTierZero() public {
        ZELTStaking fresh = new ZELTStaking(IERC20(address(usdc)), distributor, admin, _tiers());
        assertEq(fresh.tierOf(alice), 0);
        vm.prank(alice);
        vm.expectRevert(ZELTStaking.ZeltNotSet.selector);
        fresh.stake(1e18, uint64(block.timestamp + 30 days));
    }

    // ---------------------------------------------------------------- stake

    function test_stake_recordsPositionAndEmits() public {
        uint64 until = uint64(block.timestamp + 90 days);
        vm.expectEmit(address(staking));
        emit ZELTStaking.Staked(alice, 5_000e18, 5_000e18, until);
        vm.prank(alice);
        staking.stake(5_000e18, until);
        ZELTStaking.Position memory p = staking.positions(alice);
        assertEq(p.amount, 5_000e18);
        assertEq(p.lockedUntil, until);
        assertEq(staking.totalStaked(), 5_000e18);
        assertEq(zelt.balanceOf(address(staking)), 5_000e18);
    }

    function test_stake_lockBounds() public {
        vm.startPrank(alice);
        uint64 tooShort = uint64(block.timestamp + 30 days - 1);
        vm.expectRevert(abi.encodeWithSelector(ZELTStaking.InvalidLock.selector, tooShort));
        staking.stake(1e18, tooShort);
        uint64 tooLong = uint64(block.timestamp + 4 * 365 days + 1);
        vm.expectRevert(abi.encodeWithSelector(ZELTStaking.InvalidLock.selector, tooLong));
        staking.stake(1e18, tooLong);
        staking.stake(1e18, uint64(block.timestamp + 30 days));
        staking.stake(1e18, uint64(block.timestamp + 4 * 365 days));
        vm.stopPrank();
    }

    function test_stake_addAndExtend() public {
        _stake(1_000e18, 60 days);
        uint64 later = uint64(block.timestamp + 120 days);
        vm.prank(alice);
        staking.stake(500e18, later);
        assertEq(staking.positions(alice).amount, 1_500e18);
        assertEq(staking.positions(alice).lockedUntil, later);
        // extend only
        uint64 evenLater = uint64(block.timestamp + 200 days);
        vm.prank(alice);
        staking.stake(0, evenLater);
        assertEq(staking.positions(alice).lockedUntil, evenLater);
        assertEq(staking.positions(alice).amount, 1_500e18);
    }

    function test_stake_cannotShortenLock() public {
        _stake(1_000e18, 200 days);
        uint64 earlier = uint64(block.timestamp + 100 days);
        vm.prank(alice);
        vm.expectRevert(ZELTStaking.LockShortened.selector);
        staking.stake(1e18, earlier);
    }

    function test_stake_nothingToStake() public {
        vm.startPrank(alice);
        vm.expectRevert(ZELTStaking.NothingToStake.selector);
        staking.stake(0, uint64(block.timestamp + 30 days)); // no position, no amount
        staking.stake(1e18, uint64(block.timestamp + 40 days));
        uint64 same = staking.positions(alice).lockedUntil;
        vm.expectRevert(ZELTStaking.NothingToStake.selector);
        staking.stake(0, same); // no amount, no extension
        vm.stopPrank();
    }

    function test_stake_feeOnTransferCountsWhatArrived() public {
        MockFeeToken taxed = new MockFeeToken();
        ZELTStaking s = new ZELTStaking(IERC20(address(usdc)), distributor, admin, _tiers());
        vm.prank(admin);
        s.setZelt(IERC20(address(taxed)));
        taxed.mint(alice, 1_000e18);
        vm.startPrank(alice);
        taxed.approve(address(s), type(uint256).max);
        s.stake(1_000e18, uint64(block.timestamp + 30 days));
        vm.stopPrank();
        assertEq(s.positions(alice).amount, 990e18);
        assertEq(s.totalStaked(), 990e18);
        assertEq(taxed.balanceOf(address(s)), 990e18);
        assertEq(s.tierOf(alice), 0); // 990 < 1,000 threshold
    }

    // ---------------------------------------------------------------- tiers

    function test_tierOf_thresholdsWhileLocked() public {
        assertEq(staking.tierOf(alice), 0);
        _stake(999e18, 30 days);
        assertEq(staking.tierOf(alice), 0);
        _stake(1e18, 30 days); // 1,000
        assertEq(staking.tierOf(alice), 1);
        _stake(9_000e18, 30 days); // 10,000
        assertEq(staking.tierOf(alice), 2);
        _stake(90_000e18, 30 days); // 100,000
        assertEq(staking.tierOf(alice), 3);
    }

    function test_tierOf_dropsToZeroWhenLockEnds() public {
        _stake(100_000e18, 30 days);
        vm.warp(block.timestamp + 30 days - 1);
        assertEq(staking.tierOf(alice), 3);
        vm.warp(block.timestamp + 1);
        assertEq(staking.tierOf(alice), 0);
    }

    // ---------------------------------------------------------------- withdraw

    function test_withdraw_afterLock() public {
        _stake(2_000e18, 30 days);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ZELTStaking.StillLocked.selector, uint64(block.timestamp + 30 days)));
        staking.withdraw(1e18);

        vm.warp(block.timestamp + 30 days);
        vm.expectEmit(address(staking));
        emit ZELTStaking.Withdrawn(alice, 500e18);
        vm.prank(alice);
        staking.withdraw(500e18);
        assertEq(staking.positions(alice).amount, 1_500e18);
        assertEq(staking.totalStaked(), 1_500e18);
        assertEq(zelt.balanceOf(alice), 1_000_000e18 - 1_500e18);
    }

    function test_withdraw_amountChecks() public {
        _stake(2_000e18, 30 days);
        vm.warp(block.timestamp + 30 days);
        vm.startPrank(alice);
        vm.expectRevert(ZELTStaking.InsufficientStake.selector);
        staking.withdraw(0);
        vm.expectRevert(ZELTStaking.InsufficientStake.selector);
        staking.withdraw(2_000e18 + 1);
        staking.withdraw(2_000e18);
        vm.stopPrank();
        assertEq(staking.positions(alice).amount, 0);
    }

    // ---------------------------------------------------------------- tier config (48 h delay)

    function test_tiers_proposeExecute() public {
        ZELTStaking.Tiers memory t = ZELTStaking.Tiers({tier1: 5e18, tier2: 50e18, tier3: 500e18});
        vm.prank(admin);
        staking.proposeTiers(t);
        (ZELTStaking.Tiers memory pending, uint64 eta) = staking.pendingTiers();
        assertEq(pending.tier3, 500e18);
        assertEq(eta, block.timestamp + 48 hours);

        vm.expectRevert(abi.encodeWithSelector(ZELTStaking.TiersDelayNotElapsed.selector, eta));
        staking.executeTiers();
        vm.warp(eta);
        vm.prank(stranger);
        staking.executeTiers();
        assertEq(staking.tiers().tier1, 5e18);
        (, uint64 etaAfter) = staking.pendingTiers();
        assertEq(etaAfter, 0);
    }

    function test_tiers_validationAndCancel() public {
        vm.startPrank(admin);
        vm.expectRevert(ZELTStaking.InvalidTiers.selector);
        staking.proposeTiers(ZELTStaking.Tiers({tier1: 2, tier2: 1, tier3: 3}));
        vm.expectRevert(ZELTStaking.InvalidTiers.selector);
        staking.proposeTiers(ZELTStaking.Tiers({tier1: 1, tier2: 3, tier3: 2}));
        vm.expectRevert(ZELTStaking.NoPendingTiers.selector);
        staking.cancelTiers();
        staking.proposeTiers(_tiers());
        staking.cancelTiers();
        vm.stopPrank();
        vm.expectRevert(ZELTStaking.NoPendingTiers.selector);
        staking.executeTiers();
    }

    function test_tiers_onlyAdmin() public {
        bytes32 role = staking.DEFAULT_ADMIN_ROLE();
        bytes memory err = abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role);
        vm.prank(stranger);
        vm.expectRevert(err);
        staking.proposeTiers(_tiers());
        vm.prank(stranger);
        vm.expectRevert(err);
        staking.cancelTiers();
    }

    // ---------------------------------------------------------------- perk funds

    function test_forwardPerkFunds_onlyToDistributor() public {
        usdc.mint(address(staking), 50e6);
        vm.expectEmit(address(staking));
        emit ZELTStaking.PerkFundsForwarded(50e6);
        vm.prank(stranger);
        staking.forwardPerkFunds();
        assertEq(usdc.balanceOf(distributor), 50e6);
        assertEq(usdc.balanceOf(address(staking)), 0);
        vm.expectRevert(ZELTStaking.NothingToForward.selector);
        staking.forwardPerkFunds();
    }
}
