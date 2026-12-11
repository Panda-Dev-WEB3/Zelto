// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {MockUSDC} from "../../src/test-tokens/MockUSDC.sol";
import {ReloadEscrowHandler} from "./ReloadEscrowHandler.sol";

/// @notice Backend spec §3.2 invariants. CI runs this with FOUNDRY_PROFILE=ci (10,000 runs).
contract ReloadEscrowInvariantTest is Test {
    ReloadEscrow internal escrow;
    MockUSDC internal usdc;
    ReloadEscrowHandler internal handler;

    address internal admin = makeAddr("admin");
    address internal filler = makeAddr("filler");
    address internal pauser = makeAddr("pauser");
    address internal settlement = makeAddr("settlement");
    address internal feeRecipient = makeAddr("feeRecipient");

    function setUp() public {
        vm.warp(1_764_806_400);
        usdc = new MockUSDC();
        escrow = new ReloadEscrow(
            IERC20(address(usdc)),
            settlement,
            feeRecipient,
            admin,
            ReloadEscrow.Config({
                minReload: 10e6,
                perReload: 500e6,
                perAccountDay: 1_000e6,
                globalDay: 3_000e6,
                timeout: 15 minutes,
                feeBps: 150,
                costBps: 310,
                costFlat: 1.77e6
            }),
            1 // firstId
        );
        vm.startPrank(admin);
        escrow.grantRole(escrow.FILLER_ROLE(), filler);
        escrow.grantRole(escrow.PAUSER_ROLE(), pauser);
        vm.stopPrank();

        handler = new ReloadEscrowHandler(escrow, usdc, admin, filler, pauser);
        targetContract(address(handler));
    }

    /// An order is filled XOR refunded XOR open, ids are dense from 1, and a terminal state never changes.
    function invariant_orderStatusExclusiveAndFinal() public view {
        uint256 next = escrow.nextId();
        for (uint256 id = 1; id < next; id++) {
            ReloadEscrow.Status s = escrow.orders(id).status;
            assertTrue(
                s == ReloadEscrow.Status.Open || s == ReloadEscrow.Status.Filled || s == ReloadEscrow.Status.Refunded,
                "existing order without status"
            );
            ReloadEscrow.Status terminal = handler.ghostTerminal(id);
            if (terminal != ReloadEscrow.Status.None) assertEq(uint8(s), uint8(terminal), "terminal status changed");
        }
        assertEq(uint8(escrow.orders(next).status), uint8(ReloadEscrow.Status.None), "order beyond nextId");
    }

    /// Escrow USDC balance equals the sum of open orders (amount + fee).
    function invariant_balanceEqualsOpenOrders() public view {
        uint256 next = escrow.nextId();
        uint256 sumOpen;
        for (uint256 id = 1; id < next; id++) {
            ReloadEscrow.Order memory o = escrow.orders(id);
            if (o.status == ReloadEscrow.Status.Open) sumOpen += uint256(o.amount) + o.cost + o.fee;
        }
        assertEq(escrow.openTotal(), sumOpen, "openTotal != sum of open orders");
        assertEq(usdc.balanceOf(address(escrow)), sumOpen, "escrow balance != sum of open orders");
    }

    /// Each account's (and the global) daily total stays at or under the cap in force on that day.
    function invariant_dailyTotalsWithinCaps() public view {
        uint256 nDays = handler.dayCount();
        uint256 nActors = handler.actorCount();
        for (uint256 i = 0; i < nDays; i++) {
            uint256 day = handler.days_(i);
            uint256 sumAccounts;
            for (uint256 j = 0; j < nActors; j++) {
                uint256 t = escrow.accountDayTotal(handler.actors(j), day);
                assertLe(t, handler.ghostMaxPerAccountDay(day), "account daily total over cap");
                sumAccounts += t;
            }
            assertLe(escrow.globalDayTotal(day), handler.ghostMaxGlobalDay(day), "global daily total over cap");
            assertEq(escrow.globalDayTotal(day), sumAccounts, "global total != sum of account totals");
        }
    }

    /// No USDC is created or lost: every unit is with an actor, in escrow, at settlement or with the fee recipient.
    /// Settlement and the fee recipient receive exactly what fills released.
    function invariant_conservation() public view {
        uint256 total = usdc.balanceOf(address(escrow)) + usdc.balanceOf(settlement) + usdc.balanceOf(feeRecipient);
        for (uint256 j = 0; j < handler.actorCount(); j++) {
            total += usdc.balanceOf(handler.actors(j));
        }
        assertEq(total, handler.ghostMinted(), "USDC not conserved");
        assertEq(usdc.balanceOf(settlement), handler.ghostFilledAmount(), "settlement != filled amounts + costs");
        assertEq(usdc.balanceOf(feeRecipient), handler.ghostFilledFee(), "fee recipient != filled fees");
    }
}
