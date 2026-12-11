// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {IReloadEscrow} from "../src/interfaces/IReloadEscrow.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";

contract ReloadEscrowTest is Test {
    MockUSDC internal usdc;
    ReloadEscrow internal escrow;

    address internal admin = makeAddr("admin");
    address internal pauser = makeAddr("pauser");
    address internal filler = makeAddr("filler");
    address internal settlement = makeAddr("settlement");
    address internal feeSplitter = makeAddr("feeSplitter");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant CARD = keccak256("card-alice");
    bytes32 internal constant PROVIDER_REF = keccak256("provider-ref");

    // Fresh deploys start at timestamp 1; move to a realistic time so day buckets are meaningful.
    uint256 internal constant START = 1_764_806_400; // 2025-12-04 00:00:00 UTC

    function _defaultConfig() internal pure returns (ReloadEscrow.Config memory) {
        return ReloadEscrow.Config({
            minReload: 10e6,
            perReload: 500e6,
            perAccountDay: 1_000e6,
            globalDay: 5_000e6,
            timeout: 15 minutes,
            feeBps: 150,
            costBps: 0,
            costFlat: 0
        });
    }

    function setUp() public {
        vm.warp(START);
        usdc = new MockUSDC();
        escrow = new ReloadEscrow(IERC20(address(usdc)), settlement, feeSplitter, admin, _defaultConfig(), 1);
        vm.startPrank(admin);
        escrow.grantRole(escrow.FILLER_ROLE(), filler);
        escrow.grantRole(escrow.PAUSER_ROLE(), pauser);
        vm.stopPrank();
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
    }

    function _fund(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(escrow), type(uint256).max);
    }

    /// Opens with the account's signed maximum equal to the current quote (what every caller does).
    function _open(address who, uint256 amount, bytes32 orderRef) internal returns (uint256) {
        (,, uint256 total) = escrow.quote(amount);
        vm.prank(who);
        return escrow.open(CARD, amount, total, orderRef);
    }

    /// As `_open`, expecting `err` (the quote is read first, so the expectation applies to `open`).
    function _openReverts(address who, uint256 amount, bytes32 orderRef, bytes memory err) internal {
        (,, uint256 total) = escrow.quote(amount);
        vm.prank(who);
        vm.expectRevert(err);
        escrow.open(CARD, amount, total, orderRef);
    }

    function _ref(uint256 n) internal pure returns (bytes32) {
        return keccak256(abi.encode("order", n));
    }

    // ---------------------------------------------------------------- constructor

    function test_constructor_setsState() public view {
        assertEq(address(escrow.usdc()), address(usdc));
        assertEq(escrow.settlement(), settlement);
        assertEq(escrow.feeRecipient(), feeSplitter);
        assertTrue(escrow.hasRole(escrow.DEFAULT_ADMIN_ROLE(), admin));
        assertEq(escrow.nextId(), 1);
        ReloadEscrow.Config memory c = escrow.config();
        assertEq(c.perReload, 500e6);
        assertEq(c.feeBps, 150);
    }

    function test_constructor_revertsOnZeroAddresses() public {
        ReloadEscrow.Config memory c = _defaultConfig();
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(ReloadEscrow.ZeroAddress.selector);
        new ReloadEscrow(IERC20(address(0)), settlement, feeSplitter, admin, c, 1);
        vm.expectRevert(ReloadEscrow.ZeroAddress.selector);
        new ReloadEscrow(u, address(0), feeSplitter, admin, c, 1);
        vm.expectRevert(ReloadEscrow.ZeroAddress.selector);
        new ReloadEscrow(u, settlement, address(0), admin, c, 1);
        vm.expectRevert(ReloadEscrow.ZeroAddress.selector);
        new ReloadEscrow(u, settlement, feeSplitter, address(0), c, 1);
    }

    function test_constructor_revertsOnZeroFirstId() public {
        vm.expectRevert(ReloadEscrow.InvalidFirstId.selector);
        new ReloadEscrow(IERC20(address(usdc)), settlement, feeSplitter, admin, _defaultConfig(), 0);
    }

    function test_firstOrderId_isFirstId() public {
        assertEq(_open(alice, 50e6, _ref(1)), 1); // the default escrow starts at 1, as before

        escrow = new ReloadEscrow(IERC20(address(usdc)), settlement, feeSplitter, admin, _defaultConfig(), 4242);
        assertEq(escrow.nextId(), 4242);
        _fund(alice, 1_000e6);
        uint256 id = _open(alice, 50e6, _ref(1));
        assertEq(id, 4242);
        assertEq(escrow.orders(id).account, alice);
        assertEq(_open(alice, 50e6, _ref(2)), 4243);
        assertEq(escrow.nextId(), 4244);
    }

    function test_constructor_revertsOnInvalidConfig() public {
        ReloadEscrow.Config memory c = _defaultConfig();
        c.minReload = 0;
        vm.expectRevert(ReloadEscrow.InvalidConfig.selector);
        new ReloadEscrow(IERC20(address(usdc)), settlement, feeSplitter, admin, c, 1);
    }

    // ---------------------------------------------------------------- config validation (every clause)

    function _expectInvalid(ReloadEscrow.Config memory c) internal {
        vm.prank(admin);
        vm.expectRevert(ReloadEscrow.InvalidConfig.selector);
        escrow.proposeConfig(c);
    }

    function test_validate_eachClause() public {
        ReloadEscrow.Config memory c;

        c = _defaultConfig();
        c.minReload = 0;
        _expectInvalid(c);

        c = _defaultConfig();
        c.minReload = c.perReload + 1;
        _expectInvalid(c);

        c = _defaultConfig();
        c.perReload = c.perAccountDay + 1;
        _expectInvalid(c);

        c = _defaultConfig();
        c.perAccountDay = c.globalDay + 1;
        _expectInvalid(c);

        c = _defaultConfig();
        c.timeout = escrow.MIN_TIMEOUT() - 1;
        _expectInvalid(c);

        c = _defaultConfig();
        c.timeout = escrow.MAX_TIMEOUT() + 1;
        _expectInvalid(c);

        c = _defaultConfig();
        c.feeBps = escrow.MAX_FEE_BPS() + 1;
        _expectInvalid(c);

        c = _defaultConfig();
        c.costBps = escrow.MAX_COST_BPS() + 1;
        _expectInvalid(c);

        c = _defaultConfig();
        c.costFlat = escrow.MAX_COST_FLAT() + 1;
        _expectInvalid(c);
    }

    function test_validate_acceptsBoundaries() public {
        ReloadEscrow.Config memory c = ReloadEscrow.Config({
            minReload: 1,
            perReload: 1,
            perAccountDay: 1,
            globalDay: 1,
            timeout: escrow.MIN_TIMEOUT(),
            feeBps: escrow.MAX_FEE_BPS(),
            costBps: escrow.MAX_COST_BPS(),
            costFlat: escrow.MAX_COST_FLAT()
        });
        vm.prank(admin);
        escrow.proposeConfig(c);
        c.timeout = escrow.MAX_TIMEOUT();
        c.feeBps = 0;
        vm.prank(admin);
        escrow.proposeConfig(c);
    }

    // ---------------------------------------------------------------- open

    function test_open_pullsAmountPlusFeeAndEmits() public {
        uint256 amount = 100e6;
        uint256 fee = 1.5e6;
        uint64 deadline = uint64(block.timestamp + 15 minutes);
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.ReloadOpened(1, alice, CARD, amount, 0, fee, deadline);
        uint256 id = _open(alice, amount, _ref(1));

        assertEq(id, 1);
        assertEq(escrow.nextId(), 2);
        assertEq(usdc.balanceOf(address(escrow)), amount + fee);
        assertEq(usdc.balanceOf(alice), 10_000e6 - amount - fee);
        assertEq(escrow.openTotal(), amount + fee);

        ReloadEscrow.Order memory o = escrow.orders(id);
        assertEq(o.account, alice);
        assertEq(o.amount, amount);
        assertEq(o.fee, fee);
        assertEq(o.deadline, deadline);
        assertEq(o.cardRef, CARD);
        assertEq(o.orderRef, _ref(1));
        assertEq(uint8(o.status), uint8(ReloadEscrow.Status.Open));

        uint256 day = block.timestamp / 1 days;
        assertEq(o.day, day);
        assertEq(escrow.accountDayTotal(alice, day), amount);
        assertEq(escrow.globalDayTotal(day), amount);
        assertTrue(escrow.orderRefUsed(alice, _ref(1)));
    }

    function test_open_feeRoundsUp() public {
        // 10_000_001 * 150 / 10_000 = 150_000.015 -> 150_001
        assertEq(escrow.quoteFee(10_000_001), 150_001);
        uint256 id = _open(alice, 10_000_001, _ref(1));
        assertEq(escrow.orders(id).fee, 150_001);
        // exact division stays exact
        assertEq(escrow.quoteFee(100e6), 1.5e6);
    }

    function test_open_revertsBelowMinimum() public {
        _openReverts(
            alice,
            10e6 - 1,
            _ref(1),
            abi.encodeWithSelector(ReloadEscrow.AmountOutOfRange.selector, 10e6 - 1, 10e6, 500e6)
        );
    }

    function test_open_revertsAbovePerReload() public {
        _openReverts(
            alice,
            500e6 + 1,
            _ref(1),
            abi.encodeWithSelector(ReloadEscrow.AmountOutOfRange.selector, 500e6 + 1, 10e6, 500e6)
        );
    }

    function test_open_acceptsExactBounds() public {
        _open(alice, 10e6, _ref(1));
        _open(alice, 500e6, _ref(2));
    }

    function test_open_revertsOverAccountDayCap() public {
        _open(alice, 500e6, _ref(1));
        _open(alice, 500e6, _ref(2)); // exactly at 1_000e6
        _openReverts(
            alice,
            10e6,
            _ref(3),
            abi.encodeWithSelector(ReloadEscrow.AccountDayCapExceeded.selector, 1_000e6 + 10e6, 1_000e6)
        );
        // another account is unaffected
        _open(bob, 10e6, _ref(1));
    }

    function test_open_revertsOverGlobalDayCap() public {
        // five accounts at 1_000e6 each fill the 5_000e6 global cap
        for (uint256 i = 0; i < 5; i++) {
            address a = makeAddr(string(abi.encode("acct", i)));
            _fund(a, 2_000e6);
            _open(a, 500e6, _ref(1));
            _open(a, 500e6, _ref(2));
        }
        _openReverts(
            alice,
            10e6,
            _ref(1),
            abi.encodeWithSelector(ReloadEscrow.GlobalDayCapExceeded.selector, 5_000e6 + 10e6, 5_000e6)
        );
    }

    function test_open_dayRolloverResetsCaps() public {
        _open(alice, 500e6, _ref(1));
        _open(alice, 500e6, _ref(2));
        vm.warp((block.timestamp / 1 days + 1) * 1 days); // next UTC midnight
        _open(alice, 500e6, _ref(3));
        assertEq(escrow.accountDayTotal(alice, block.timestamp / 1 days), 500e6);
    }

    function test_open_revertsOnReusedOrderRef() public {
        _open(alice, 10e6, _ref(1));
        _openReverts(alice, 10e6, _ref(1), abi.encodeWithSelector(ReloadEscrow.OrderRefUsed.selector, _ref(1)));
        // same ref from another account is fine
        _open(bob, 10e6, _ref(1));
    }

    function test_open_revertsOnZeroCardRef() public {
        vm.prank(alice);
        vm.expectRevert(ReloadEscrow.ZeroRef.selector);
        escrow.open(bytes32(0), 10e6, 10.15e6, _ref(1));
    }

    function test_open_revertsOnZeroOrderRef() public {
        vm.prank(alice);
        vm.expectRevert(ReloadEscrow.ZeroRef.selector);
        escrow.open(CARD, 10e6, 10.15e6, bytes32(0));
    }

    function test_open_revertsWhenPaused() public {
        vm.prank(pauser);
        escrow.pause();
        _openReverts(alice, 10e6, _ref(1), abi.encodeWithSelector(Pausable.EnforcedPause.selector));
    }

    function test_open_revertsWithoutAllowance() public {
        usdc.mint(stranger, 100e6);
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(escrow), 0, 10.15e6)
        );
        escrow.open(CARD, 10e6, 10.15e6, _ref(1));
    }

    // ---------------------------------------------------------------- the account's signed maximum (maxTotal)

    function _inflatedConfig() internal pure returns (ReloadEscrow.Config memory c) {
        c = _defaultConfig();
        c.minReload = 1;
        c.costFlat = 100e6; // MAX_COST_FLAT
        c.costBps = 1_000;
        c.feeBps = 1_000;
    }

    function test_open_maxTotalExactlyTheTotalSucceeds() public {
        _withIzipayCost();
        (,, uint256 total) = escrow.quote(100e6);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        uint256 id = escrow.open(CARD, 100e6, total, _ref(1));
        assertEq(usdc.balanceOf(alice), before - total);
        assertEq(escrow.openTotal(), total);
        assertEq(uint256(escrow.orders(id).amount) + escrow.orders(id).cost + escrow.orders(id).fee, total);
    }

    function test_open_revertsWhenTotalAboveMaxTotal() public {
        _withIzipayCost();
        (,, uint256 total) = escrow.quote(100e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.TotalAboveMax.selector, total, total - 1));
        escrow.open(CARD, 100e6, total - 1, _ref(1));
    }

    /// An escrow admin raises cost and fee to the bounds (48 h later): an `open` whose maximum was signed under the
    /// old terms takes nothing.
    function test_open_maxTotalFromOldConfigRevertsAfterInflation() public {
        (,, uint256 oldTotal) = escrow.quote(1);
        vm.prank(admin);
        escrow.proposeConfig(_inflatedConfig());
        vm.warp(block.timestamp + 48 hours);
        escrow.executeConfig();
        (,, uint256 newTotal) = escrow.quote(1);
        assertEq(newTotal, 1 + (1 + 100e6) + 1); // ceil'd 10 % cost + $100 flat, ceil'd 10 % fee

        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.TotalAboveMax.selector, newTotal, oldTotal));
        escrow.open(CARD, 1, oldTotal, _ref(1));
        assertEq(usdc.balanceOf(alice), before);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function testFuzz_open_neverPullsMoreThanMaxTotal(uint256 amount, uint256 maxTotal) public {
        _withIzipayCost();
        amount = bound(amount, 10e6, 500e6);
        (,, uint256 total) = escrow.quote(amount);
        maxTotal = bound(maxTotal, amount, total + 10e6);
        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        if (maxTotal < total) {
            vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.TotalAboveMax.selector, total, maxTotal));
            escrow.open(CARD, amount, maxTotal, _ref(1));
        } else {
            escrow.open(CARD, amount, maxTotal, _ref(1));
            assertEq(before - usdc.balanceOf(alice), total); // exactly the total, never the maximum
        }
        assertLe(before - usdc.balanceOf(alice), maxTotal);
    }

    // ---------------------------------------------------------------- fill

    function test_fill_paysSettlementAndFee() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.ReloadFilled(id, PROVIDER_REF);
        vm.prank(filler);
        escrow.fill(id, PROVIDER_REF);

        assertEq(usdc.balanceOf(settlement), 100e6);
        assertEq(usdc.balanceOf(feeSplitter), 1.5e6);
        assertEq(usdc.balanceOf(address(escrow)), 0);
        assertEq(escrow.openTotal(), 0);
        assertEq(uint8(escrow.orders(id).status), uint8(ReloadEscrow.Status.Filled));
        // a filled order keeps counting toward the day
        assertEq(escrow.accountDayTotal(alice, block.timestamp / 1 days), 100e6);
    }

    function test_fill_withZeroFeeSkipsFeeTransfer() public {
        ReloadEscrow.Config memory c = _defaultConfig();
        c.feeBps = 0;
        vm.prank(admin);
        escrow.proposeConfig(c);
        vm.warp(block.timestamp + 48 hours);
        escrow.executeConfig();

        uint256 id = _open(alice, 100e6, _ref(1));
        assertEq(escrow.orders(id).fee, 0);
        vm.prank(filler);
        escrow.fill(id, PROVIDER_REF);
        assertEq(usdc.balanceOf(settlement), 100e6);
        assertEq(usdc.balanceOf(feeSplitter), 0);
    }

    function test_fill_revertsForNonFiller() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, escrow.FILLER_ROLE()
            )
        );
        vm.prank(stranger);
        escrow.fill(id, PROVIDER_REF);
    }

    function test_fill_revertsOnUnknownId() public {
        vm.prank(filler);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.NotOpen.selector, 42));
        escrow.fill(42, PROVIDER_REF);
    }

    function test_fill_revertsTwice() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.startPrank(filler);
        escrow.fill(id, PROVIDER_REF);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.NotOpen.selector, id));
        escrow.fill(id, PROVIDER_REF);
        vm.stopPrank();
    }

    function test_fill_revertsAfterRefund() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.warp(block.timestamp + 15 minutes);
        escrow.refund(id);
        vm.prank(filler);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.NotOpen.selector, id));
        escrow.fill(id, PROVIDER_REF);
    }

    function test_fill_revertsAtDeadline() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.warp(escrow.orders(id).deadline);
        vm.prank(filler);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.DeadlinePassed.selector, id));
        escrow.fill(id, PROVIDER_REF);
    }

    function test_fill_worksJustBeforeDeadline() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.warp(escrow.orders(id).deadline - 1);
        vm.prank(filler);
        escrow.fill(id, PROVIDER_REF);
    }

    function test_fill_revertsOnZeroProviderRef() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.prank(filler);
        vm.expectRevert(ReloadEscrow.ZeroRef.selector);
        escrow.fill(id, bytes32(0));
    }

    function test_fill_worksWhilePaused() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.prank(pauser);
        escrow.pause();
        vm.prank(filler);
        escrow.fill(id, PROVIDER_REF);
        assertEq(usdc.balanceOf(settlement), 100e6);
    }

    // ---------------------------------------------------------------- refund

    function test_refund_returnsEverythingToAccount() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.warp(block.timestamp + 15 minutes);
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.ReloadRefunded(id);
        vm.prank(stranger); // anyone can trigger it; the money still goes to the account
        escrow.refund(id);

        assertEq(usdc.balanceOf(alice), 10_000e6);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(usdc.balanceOf(address(escrow)), 0);
        assertEq(escrow.openTotal(), 0);
        assertEq(uint8(escrow.orders(id).status), uint8(ReloadEscrow.Status.Refunded));
    }

    function test_refund_revertsBeforeDeadline() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.warp(escrow.orders(id).deadline - 1);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.DeadlineNotReached.selector, id));
        escrow.refund(id);
    }

    function test_refund_revertsAfterFill() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.prank(filler);
        escrow.fill(id, PROVIDER_REF);
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.NotOpen.selector, id));
        escrow.refund(id);
    }

    function test_refund_revertsTwice() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.warp(block.timestamp + 15 minutes);
        escrow.refund(id);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.NotOpen.selector, id));
        escrow.refund(id);
    }

    function test_refund_revertsOnUnknownId() public {
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.NotOpen.selector, 7));
        escrow.refund(7);
    }

    function test_refund_givesBackDailyAllowance() public {
        _open(alice, 500e6, _ref(1));
        uint256 id = _open(alice, 500e6, _ref(2));
        vm.warp(block.timestamp + 15 minutes);
        escrow.refund(id);
        uint256 day = block.timestamp / 1 days;
        assertEq(escrow.accountDayTotal(alice, day), 500e6);
        assertEq(escrow.globalDayTotal(day), 500e6);
        _open(alice, 500e6, _ref(3)); // fits again the same day
    }

    function test_refund_worksWhilePaused() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        vm.prank(pauser);
        escrow.pause();
        vm.warp(block.timestamp + 15 minutes);
        escrow.refund(id);
        assertEq(usdc.balanceOf(alice), 10_000e6);
    }

    // ---------------------------------------------------------------- config changes (48 h delay)

    function test_config_proposeExecute() public {
        ReloadEscrow.Config memory c = _defaultConfig();
        c.perReload = 250e6;
        vm.prank(admin);
        escrow.proposeConfig(c);
        (ReloadEscrow.Config memory pending, uint64 eta) = escrow.pendingConfig();
        assertEq(pending.perReload, 250e6);
        assertEq(eta, block.timestamp + 48 hours);

        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.ConfigDelayNotElapsed.selector, eta));
        escrow.executeConfig();

        vm.warp(eta);
        vm.prank(stranger); // anyone may apply a config that has waited out the delay
        escrow.executeConfig();
        (uint256 perReload,,,) = escrow.caps();
        assertEq(perReload, 250e6);
        (, uint64 etaAfter) = escrow.pendingConfig();
        assertEq(etaAfter, 0);
    }

    function test_config_executeWithoutPendingReverts() public {
        vm.expectRevert(ReloadEscrow.NoPendingConfig.selector);
        escrow.executeConfig();
    }

    function test_config_cancel() public {
        vm.prank(admin);
        escrow.proposeConfig(_defaultConfig());
        vm.prank(admin);
        escrow.cancelConfig();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(ReloadEscrow.NoPendingConfig.selector);
        escrow.executeConfig();
    }

    function test_config_cancelWithoutPendingReverts() public {
        vm.prank(admin);
        vm.expectRevert(ReloadEscrow.NoPendingConfig.selector);
        escrow.cancelConfig();
    }

    function test_config_onlyAdminProposesAndCancels() public {
        bytes memory err = abi.encodeWithSelector(
            IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, escrow.DEFAULT_ADMIN_ROLE()
        );
        vm.prank(stranger);
        vm.expectRevert(err);
        escrow.proposeConfig(_defaultConfig());
        vm.prank(stranger);
        vm.expectRevert(err);
        escrow.cancelConfig();
    }

    function test_config_openOrdersKeepTheirTermsAfterChange() public {
        uint256 id = _open(alice, 100e6, _ref(1));
        uint64 deadline = escrow.orders(id).deadline;

        ReloadEscrow.Config memory c = _defaultConfig();
        c.timeout = 1 days;
        c.feeBps = 300;
        vm.prank(admin);
        escrow.proposeConfig(c);
        vm.warp(block.timestamp + 48 hours);
        escrow.executeConfig();

        // the old order kept its deadline and fee (it is long past its deadline now)
        assertEq(escrow.orders(id).deadline, deadline);
        assertEq(escrow.orders(id).fee, 1.5e6);
        escrow.refund(id);

        uint256 id2 = _open(alice, 100e6, _ref(2));
        assertEq(escrow.orders(id2).fee, 3e6);
        assertEq(escrow.orders(id2).deadline, block.timestamp + 1 days);
    }

    // ---------------------------------------------------------------- pause

    function test_pause_onlyPauser() public {
        bytes32 role = escrow.PAUSER_ROLE();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role));
        escrow.pause();
    }

    function test_unpause_onlyAdmin() public {
        vm.prank(pauser);
        escrow.pause();
        bytes32 role = escrow.DEFAULT_ADMIN_ROLE();
        vm.prank(pauser);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, pauser, role));
        escrow.unpause();
        vm.prank(admin);
        escrow.unpause();
        _open(alice, 10e6, _ref(1));
    }

    // ---------------------------------------------------------------- supplier cost (izipay: 3% + $1.70 per top-up)

    function _withIzipayCost() internal {
        ReloadEscrow.Config memory c = _defaultConfig();
        c.costBps = 310;
        c.costFlat = 1.77e6;
        vm.prank(admin);
        escrow.proposeConfig(c);
        vm.warp(block.timestamp + 48 hours);
        escrow.executeConfig();
    }

    function test_cost_pulledAndPassedToSettlement() public {
        _withIzipayCost();
        (uint256 cost, uint256 fee, uint256 total) = escrow.quote(100e6);
        assertEq(cost, 4.87e6); // 3.10 + 1.77
        assertEq(fee, 1.5e6);
        assertEq(total, 106.37e6);

        uint64 deadline = uint64(block.timestamp + 15 minutes);
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.ReloadOpened(1, alice, CARD, 100e6, 4.87e6, 1.5e6, deadline);
        uint256 id = _open(alice, 100e6, _ref(1));
        assertEq(escrow.orders(id).cost, 4.87e6);
        assertEq(usdc.balanceOf(address(escrow)), 106.37e6);
        assertEq(escrow.openTotal(), 106.37e6);
        // the day cap counts the reload amount only
        assertEq(escrow.accountDayTotal(alice, block.timestamp / 1 days), 100e6);

        vm.prank(filler);
        escrow.fill(id, PROVIDER_REF);
        assertEq(usdc.balanceOf(settlement), 104.87e6);
        assertEq(usdc.balanceOf(feeSplitter), 1.5e6);
        assertEq(escrow.openTotal(), 0);
    }

    function test_cost_refundedInFull() public {
        _withIzipayCost();
        uint256 before = usdc.balanceOf(alice);
        uint256 id = _open(alice, 100e6, _ref(1));
        assertEq(usdc.balanceOf(alice), before - 106.37e6);
        vm.warp(block.timestamp + 15 minutes);
        escrow.refund(id);
        assertEq(usdc.balanceOf(alice), before);
        assertEq(usdc.balanceOf(settlement), 0);
    }

    /// The izipay cost settings always cover the supplier: paying A = amount + cost on an izipay invoice credits the
    /// card with A * 0.97 - 1.70, which must be at least the reload amount.
    function testFuzz_cost_coversIzipayCharge(uint256 amount) public {
        _withIzipayCost();
        amount = bound(amount, 5e6, 500e6);
        (uint256 cost,,) = escrow.quote(amount);
        uint256 invoice = amount + cost;
        uint256 credited = invoice * 97 / 100 - 1.7e6;
        assertGe(credited, amount);
        assertLe(credited - amount, 0.06e6); // and does not overcharge by more than a few cents
    }

    // ---------------------------------------------------------------- views

    function test_caps_matchesSpecShape() public view {
        (uint256 perReload, uint256 perAccountDay, uint256 globalDay, uint64 timeout) = escrow.caps();
        assertEq(perReload, 500e6);
        assertEq(perAccountDay, 1_000e6);
        assertEq(globalDay, 5_000e6);
        assertEq(timeout, 15 minutes);
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_openThenRefundIsLossless(uint256 amount, uint256 wait) public {
        amount = bound(amount, 10e6, 500e6);
        wait = bound(wait, 15 minutes, 30 days);
        uint256 before = usdc.balanceOf(alice);
        uint256 id = _open(alice, amount, _ref(1));
        vm.warp(block.timestamp + wait);
        escrow.refund(id);
        assertEq(usdc.balanceOf(alice), before);
    }

    function testFuzz_feeIsCeilOfBps(uint256 amount) public view {
        amount = bound(amount, 1, type(uint128).max);
        uint256 fee = escrow.quoteFee(amount);
        assertGe(fee * 10_000, amount * 150);
        assertLt(fee * 10_000, amount * 150 + 10_000);
    }
}
