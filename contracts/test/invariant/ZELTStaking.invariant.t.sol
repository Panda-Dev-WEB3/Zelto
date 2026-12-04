// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ZELTStaking} from "../../src/ZELTStaking.sol";
import {MockUSDC} from "../../src/test-tokens/MockUSDC.sol";
import {MockToken} from "../mocks/MockTokens.sol";

contract ZELTStakingHandler is Test {
    ZELTStaking public immutable staking;
    MockToken public immutable zelt;
    address[3] public actors;

    constructor(ZELTStaking staking_, MockToken zelt_) {
        staking = staking_;
        zelt = zelt_;
        for (uint256 i = 0; i < 3; i++) {
            actors[i] = makeAddr(string(abi.encodePacked("staker", vm.toString(i))));
            zelt.mint(actors[i], 10_000_000e18);
            vm.prank(actors[i]);
            zelt.approve(address(staking), type(uint256).max);
        }
    }

    function stake(uint256 who, uint256 amount, uint256 lockFor) external {
        address a = actors[who % 3];
        amount = who % 5 == 0 ? 0 : bound(amount, 1, 200_000e18);
        uint64 until = uint64(block.timestamp + bound(lockFor, 30 days, 4 * 365 days));
        vm.prank(a);
        staking.stake(amount, until);
    }

    function withdraw(uint256 who, uint256 amount) external {
        address a = actors[who % 3];
        uint256 held = staking.positions(a).amount;
        if (held == 0) return;
        vm.prank(a);
        staking.withdraw(bound(amount, 1, held));
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 400 days));
    }
}

contract ZELTStakingInvariantTest is Test {
    ZELTStaking internal staking;
    MockToken internal zelt;
    ZELTStakingHandler internal handler;

    function setUp() public {
        vm.warp(1_764_806_400);
        zelt = new MockToken("ZELT", "ZELT");
        address admin = makeAddr("admin");
        staking = new ZELTStaking(
            IERC20(address(new MockUSDC())),
            makeAddr("distributor"),
            admin,
            ZELTStaking.Tiers({tier1: 1_000e18, tier2: 10_000e18, tier3: 100_000e18})
        );
        vm.prank(admin);
        staking.setZelt(IERC20(address(zelt)));
        handler = new ZELTStakingHandler(staking, zelt);
        targetContract(address(handler));
    }

    /// Positions add up to totalStaked, which is exactly the ZELT the contract holds.
    function invariant_positionsMatchBalance() public view {
        uint256 sum;
        for (uint256 i = 0; i < 3; i++) {
            sum += staking.positions(handler.actors(i)).amount;
        }
        assertEq(sum, staking.totalStaked());
        assertEq(zelt.balanceOf(address(staking)), staking.totalStaked());
    }

    /// Tiers are 0-3, and 0 whenever a position is not locked.
    function invariant_tierOnlyWhileLocked() public view {
        for (uint256 i = 0; i < 3; i++) {
            address a = handler.actors(i);
            uint8 t = staking.tierOf(a);
            assertLe(t, 3);
            if (block.timestamp >= staking.positions(a).lockedUntil) assertEq(t, 0);
        }
    }
}
