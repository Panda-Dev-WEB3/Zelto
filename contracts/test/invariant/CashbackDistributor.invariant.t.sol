// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CashbackDistributor} from "../../src/CashbackDistributor.sol";
import {MockUSDC} from "../../src/test-tokens/MockUSDC.sol";
import {CashbackDistributorHandler} from "./CashbackDistributorHandler.sol";

contract CashbackDistributorInvariantTest is Test {
    CashbackDistributor internal dist;
    MockUSDC internal usdc;
    CashbackDistributorHandler internal handler;

    function setUp() public {
        vm.warp(1_764_806_400);
        usdc = new MockUSDC();
        address admin = makeAddr("admin");
        address publisher = makeAddr("publisher");
        dist = new CashbackDistributor(IERC20(address(usdc)), admin, publisher);
        handler = new CashbackDistributorHandler(dist, usdc, admin, publisher);
        targetContract(address(handler));
    }

    /// The pool can never be overdrawn: what is owed to posted epochs is always covered by the balance.
    function invariant_reservedCoveredByBalance() public view {
        assertLe(dist.reserved(), usdc.balanceOf(address(dist)));
    }

    /// reserved == sum over posted (not vetoed/expired) epochs of total - claimed; no epoch pays more than its total.
    function invariant_reservedMatchesEpochs() public view {
        uint256 owed;
        for (uint256 i = 0; i < handler.epochCount(); i++) {
            CashbackDistributor.Epoch memory e = dist.epochs(handler.epochIds(i));
            assertLe(e.claimed, e.total, "epoch paid more than its total");
            if (e.status == CashbackDistributor.Status.Posted) owed += e.total - e.claimed;
        }
        assertEq(dist.reserved(), owed);
    }

    /// Each (epoch, account) is paid at most once.
    function invariant_noDoubleClaim() public view {
        for (uint256 i = 0; i < handler.epochCount(); i++) {
            uint256 epoch = handler.epochIds(i);
            for (uint256 j = 0; j < 4; j++) {
                assertLe(handler.ghostClaimCount(epoch, j), 1);
            }
        }
    }

    /// Conservation: funded = still held + paid out to accounts.
    function invariant_conservation() public view {
        assertEq(usdc.balanceOf(address(dist)) + handler.ghostPaidOut(), handler.ghostFunded());
    }
}
