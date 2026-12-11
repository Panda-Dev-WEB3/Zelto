// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";
import {AutoReloadPolicy} from "../src/autoreload/AutoReloadPolicy.sol";
import {IModule, PackedUserOperation} from "../src/autoreload/IKernelModules.sol";
import {SessionKeySigner} from "../src/autoreload/SessionKeySigner.sol";

contract AutoReloadPolicyTest is Test {
    AutoReloadPolicy internal policy;
    address internal account = makeAddr("account");
    address internal other = makeAddr("other");
    address internal escrow = makeAddr("escrow");
    address internal usdc = makeAddr("usdc");
    bytes32 internal constant ID = bytes32(bytes4(0x5a17a710));
    bytes32 internal constant CARD = keccak256("card");
    uint48 internal expiry;
    uint256 internal today;

    bytes4 internal constant EXECUTE = bytes4(keccak256("execute(bytes32,bytes)"));
    bytes4 internal constant OPEN = bytes4(keccak256("open(bytes32,uint256,uint256,bytes32)"));
    bytes4 internal constant OLD_OPEN = bytes4(keccak256("open(bytes32,uint256,bytes32)"));

    function setUp() public {
        vm.warp(1_764_806_400 + 3 hours);
        policy = new AutoReloadPolicy();
        expiry = uint48(block.timestamp + 30 days);
        today = block.timestamp / 1 days;
        _install(account, _rules(expiry));
    }

    // ---------------------------------------------------------------- helpers

    function _rules(uint48 exp) internal view returns (bytes memory) {
        // escrow, cardRef, floor $50, target $150, max per reload $100, daily cap $250, expiry
        return abi.encode(escrow, CARD, uint128(50e6), uint128(150e6), uint128(100e6), uint128(250e6), exp);
    }

    function _install(address who, bytes memory r) internal {
        vm.prank(who);
        policy.onInstall(abi.encodePacked(ID, r));
    }

    /// `open` with the signed maximum equal to the amount (no cost or fee).
    function _openCall(bytes32 cardRef, uint256 amount) internal pure returns (bytes memory) {
        return _openCall(cardRef, amount, amount);
    }

    function _openCall(bytes32 cardRef, uint256 amount, uint256 maxTotal) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(OPEN, cardRef, amount, maxTotal, keccak256("order"));
    }

    function _exec(address target, uint256 value, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(EXECUTE, bytes32(0), abi.encodePacked(target, value, data));
    }

    function _op(bytes memory callData, uint256 day) internal view returns (PackedUserOperation memory op) {
        op.sender = account;
        op.callData = callData;
        op.signature = abi.encode(day);
    }

    function _check(PackedUserOperation memory op) internal returns (uint256) {
        vm.prank(account);
        return policy.checkUserOpPolicy(ID, op);
    }

    function _reload(uint256 amount, uint256 day) internal returns (uint256) {
        return _check(_op(_exec(escrow, 0, _openCall(CARD, amount)), day));
    }

    function _reload(uint256 amount, uint256 maxTotal, uint256 day) internal returns (uint256) {
        return _check(_op(_exec(escrow, 0, _openCall(CARD, amount, maxTotal)), day));
    }

    // ---------------------------------------------------------------- install / uninstall

    function test_install_storesRules() public view {
        AutoReloadPolicy.Rules memory r = policy.rules(ID, account);
        assertEq(r.escrow, escrow);
        assertEq(r.cardRef, CARD);
        assertEq(r.floor, 50e6);
        assertEq(r.target, 150e6);
        assertEq(r.maxPerReload, 100e6);
        assertEq(r.dailyCap, 250e6);
        assertEq(r.expiry, expiry);
        assertTrue(policy.isInitialized(account));
        assertFalse(policy.isInitialized(other));
        assertTrue(policy.isModuleType(5));
        assertFalse(policy.isModuleType(6));
    }

    function test_install_twiceReverts() public {
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(IModule.AlreadyInitialized.selector, account));
        policy.onInstall(abi.encodePacked(ID, _rules(expiry)));
    }

    function test_install_validation() public {
        bytes[8] memory bad = [
            abi.encode(address(0), CARD, uint128(50e6), uint128(150e6), uint128(100e6), uint128(250e6), expiry),
            abi.encode(escrow, bytes32(0), uint128(50e6), uint128(150e6), uint128(100e6), uint128(250e6), expiry),
            abi.encode(escrow, CARD, uint128(50e6), uint128(150e6), uint128(0), uint128(250e6), expiry),
            abi.encode(escrow, CARD, uint128(50e6), uint128(150e6), uint128(100e6), uint128(99e6), expiry),
            abi.encode(escrow, CARD, uint128(150e6), uint128(150e6), uint128(100e6), uint128(250e6), expiry),
            abi.encode(escrow, CARD, uint128(50e6), uint128(150e6), uint128(100e6), uint128(250e6), uint48(block.timestamp)),
            abi.encode(
                escrow, CARD, uint128(50e6), uint128(150e6), uint128(100e6), uint128(250e6), uint48(block.timestamp + 90 days + 1)
            ),
            abi.encode(escrow, CARD, uint128(50e6), uint128(150e6), uint128(100e6), uint128(250e6), uint48(block.timestamp + 90 days))
        ];
        for (uint256 i = 0; i < 7; i++) {
            vm.prank(other);
            vm.expectRevert(AutoReloadPolicy.InvalidRules.selector);
            policy.onInstall(abi.encodePacked(ID, bad[i]));
        }
        _install(other, bad[7]); // exactly 90 days is allowed
    }

    function test_uninstall() public {
        vm.prank(account);
        policy.onUninstall(abi.encodePacked(ID));
        assertEq(policy.rules(ID, account).escrow, address(0));
        assertFalse(policy.isInitialized(account));
        assertEq(_reload(10e6, today), 1); // nothing installed any more
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(IModule.NotInitialized.selector, account));
        policy.onUninstall(abi.encodePacked(ID));
    }

    // ---------------------------------------------------------------- what the session key may do

    function test_reload_validForThatDayOnly() public {
        uint256 vd = _reload(100e6, today);
        assertEq(vd & type(uint160).max, 0); // success
        assertEq((vd >> 160) & type(uint48).max, today * 1 days + 1 days - 1); // validUntil: end of that day
        assertEq(vd >> 208, today * 1 days); // validAfter: start of that day
        assertEq(policy.rules(ID, account).spent, 100e6);
        assertEq(policy.remaining(ID, account, today), 150e6);
    }

    function test_reload_dailyCapAcrossOps() public {
        assertEq(_reload(100e6, today), (today * 1 days + 1 days - 1) << 160 | (today * 1 days) << 208);
        _reload(100e6, today);
        assertEq(_reload(50e6 + 1, today), 1); // 250e6 + 1 > cap
        assertEq(_reload(50e6, today) & 1, 0); // exactly the cap
        assertEq(policy.remaining(ID, account, today), 0);
        // a new day starts a new budget; going back to an earlier day is refused
        assertEq(_reload(100e6, today + 1) & 1, 0);
        assertEq(policy.remaining(ID, account, today + 1), 150e6);
        assertEq(policy.remaining(ID, account, today), 0);
        assertEq(policy.remaining(ID, account, today + 2), 250e6);
        assertEq(policy.remaining(ID, other, today), 0); // no policy installed
        assertEq(_reload(10e6, today), 1);
    }

    function test_reload_expiryCapsTheWindow() public {
        uint256 lastDay = expiry / 1 days;
        uint256 vd = _reload(10e6, lastDay);
        assertEq((vd >> 160) & type(uint48).max, expiry); // ends at expiry, not at the end of the day
        assertEq(_reload(10e6, lastDay + 1), 1); // the whole day is after expiry
    }

    function test_reload_refusesAbsurdDays() public {
        assertEq(_reload(10e6, uint256(type(uint48).max) / 1 days + 1), 1);
    }

    function test_reload_perReloadMaximumAndZero() public {
        assertEq(_reload(100e6 + 1, today), 1);
        assertEq(_reload(0, today), 1);
        assertEq(_reload(0, 10e6, today), 1);
    }

    // ---------------------------------------------------------------- maxTotal: what leaves the account

    function test_reload_maxTotalAboveMaxPerReloadFails() public {
        assertEq(_reload(50e6, 100e6 + 1, today), 1); // amount fits, the total the account would pay does not
        assertEq(policy.rules(ID, account).spent, 0);
        assertEq(_reload(50e6, 100e6, today) & 1, 0); // exactly maxPerReload
        assertEq(policy.rules(ID, account).spent, 100e6); // the day counts the maximum, not the amount
    }

    function test_reload_amountAboveMaxTotalFails() public {
        assertEq(_reload(60e6, 60e6 - 1, today), 1);
        assertEq(_reload(60e6, 60e6, today) & 1, 0);
    }

    function test_reload_dayBudgetCountsMaxTotal() public {
        // maxPerReload $100, dailyCap $100; each reload: amount $50, total $60 (cost and fee included)
        vm.prank(other);
        policy.onInstall(
            abi.encodePacked(
                ID, abi.encode(escrow, CARD, uint128(50e6), uint128(150e6), uint128(100e6), uint128(100e6), expiry)
            )
        );
        PackedUserOperation memory op = _op(_exec(escrow, 0, _openCall(CARD, 50e6, 60e6)), today);
        vm.prank(other);
        assertEq(policy.checkUserOpPolicy(ID, op) & 1, 0);
        assertEq(policy.remaining(ID, other, today), 40e6);
        vm.prank(other);
        assertEq(policy.checkUserOpPolicy(ID, op), 1); // 60 + 60 > 100, although 50 + 50 would fit
        assertEq(policy.remaining(ID, other, today), 40e6);
    }

    function test_refuses_theOldOpenSignature() public {
        bytes memory old = abi.encodeWithSelector(OLD_OPEN, CARD, 10e6, keccak256("order"));
        assertEq(_check(_op(_exec(escrow, 0, old), today)), 1);
        // old selector padded to the new length
        bytes memory padded = abi.encodeWithSelector(OLD_OPEN, CARD, 10e6, 10e6, keccak256("order"));
        assertEq(_check(_op(_exec(escrow, 0, padded), today)), 1);
    }

    // ---------------------------------------------------------------- everything else is refused

    function test_refuses_otherCardTargetValueOrFunction() public {
        assertEq(_check(_op(_exec(escrow, 0, _openCall(keccak256("someone else"), 10e6)), today)), 1);
        assertEq(_check(_op(_exec(usdc, 0, _openCall(CARD, 10e6)), today)), 1);
        assertEq(_check(_op(_exec(escrow, 1, _openCall(CARD, 10e6)), today)), 1);
        bytes memory transfer = abi.encodeWithSignature("transfer(address,uint256)", other, 10e6);
        assertEq(_check(_op(_exec(usdc, 0, transfer), today)), 1);
        bytes memory approve = abi.encodeWithSignature("approve(address,uint256)", other, type(uint256).max);
        assertEq(_check(_op(_exec(usdc, 0, approve), today)), 1);
        bytes memory fill = abi.encodeWithSignature("fill(uint256,bytes32)", 1, keccak256("x"));
        assertEq(_check(_op(_exec(escrow, 0, fill), today)), 1);
        // a self-call (e.g. installing a module) is a call to another target
        bytes memory install = abi.encodeWithSignature("installModule(uint256,address,bytes)", 1, other, "");
        assertEq(_check(_op(_exec(account, 0, install), today)), 1);
        // same selector, wrong length (extra calldata)
        assertEq(_check(_op(_exec(escrow, 0, abi.encodePacked(_openCall(CARD, 10e6), uint256(1))), today)), 1);
    }

    function test_refuses_batchDelegatecallAndOtherEntryPoints() public {
        bytes memory exec = abi.encodePacked(escrow, uint256(0), _openCall(CARD, 10e6));
        // batch (0x01) and delegatecall (0xff) call types, and the try exec type (0x01)
        assertEq(_check(_op(abi.encodeWithSelector(EXECUTE, bytes32(bytes1(0x01)), exec), today)), 1);
        assertEq(_check(_op(abi.encodeWithSelector(EXECUTE, bytes32(bytes1(0xff)), exec), today)), 1);
        assertEq(_check(_op(abi.encodeWithSelector(EXECUTE, bytes32(bytes2(0x0001)), exec), today)), 1);
        // another account entry point
        bytes memory executeFromExecutor = abi.encodeWithSignature("executeFromExecutor(bytes32,bytes)", bytes32(0), exec);
        assertEq(_check(_op(executeFromExecutor, today)), 1);
        assertEq(_check(_op(hex"e9ae5c53", today)), 1); // too short
    }

    function test_refuses_deployInitCodeAndBadSignatureSlot() public {
        PackedUserOperation memory op = _op(_exec(escrow, 0, _openCall(CARD, 10e6)), today);
        op.initCode = hex"01";
        assertEq(_check(op), 1);
        op = _op(_exec(escrow, 0, _openCall(CARD, 10e6)), today);
        op.signature = abi.encodePacked(uint128(today));
        assertEq(_check(op), 1);
    }

    function test_refuses_otherAccounts() public {
        PackedUserOperation memory op = _op(_exec(escrow, 0, _openCall(CARD, 10e6)), today);
        vm.prank(other); // other account has no rules
        assertEq(policy.checkUserOpPolicy(ID, op), 1);
        vm.prank(account); // other permission id
        assertEq(policy.checkUserOpPolicy(bytes32(bytes4(0xdeadbeef)), op), 1);
    }

    function test_neverValidatesErc1271() public view {
        assertEq(policy.checkSignaturePolicy(ID, account, keccak256("x"), ""), 1);
    }

    function testFuzz_dayTotalNeverExceedsCap(uint256[6] memory amounts, uint256[6] memory extras) public {
        uint256 total;
        for (uint256 i = 0; i < amounts.length; i++) {
            uint256 a = bound(amounts[i], 1, 100e6);
            uint256 m = a + bound(extras[i], 0, 100e6 - a); // maxTotal in [amount, maxPerReload]
            uint256 vd = _reload(a, m, today);
            if (vd == 1) {
                assertGt(total + m, 250e6);
            } else {
                total += m;
            }
        }
        assertLe(total, 250e6);
        assertEq(policy.rules(ID, account).spent, total);
    }
}

/// @notice End to end with the real escrow: a fully compromised session key AND a malicious escrow admin who has
/// raised cost and fee to their bounds (48 h delay waited out). What leaves the account in one UTC day stays within
/// the user's dailyCap, and no single reload takes more than maxPerReload.
contract AutoReloadInflatedEscrowTest is Test {
    AutoReloadPolicy internal policy;
    ReloadEscrow internal escrow;
    MockUSDC internal usdc;
    address internal account = makeAddr("account");
    address internal escrowAdmin = makeAddr("escrowAdmin");
    bytes32 internal constant ID = bytes32(bytes4(0x5a17a710));
    bytes32 internal constant CARD = keccak256("card");
    bytes4 internal constant EXECUTE = bytes4(keccak256("execute(bytes32,bytes)"));
    uint256 internal constant MAX_PER_RELOAD = 150e6;
    uint256 internal constant DAILY_CAP = 250e6;
    uint256 internal today;
    uint256 internal refs;

    function setUp() public {
        vm.warp(1_764_806_400 + 3 hours);
        usdc = new MockUSDC();
        escrow = new ReloadEscrow(
            IERC20(address(usdc)),
            makeAddr("settlement"),
            makeAddr("feeSplitter"),
            escrowAdmin,
            ReloadEscrow.Config({ // the testnet deployment's terms
                minReload: 5e6,
                perReload: 500e6,
                perAccountDay: 1_000e6,
                globalDay: 100_000e6,
                timeout: 5 minutes,
                feeBps: 150,
                costBps: 310,
                costFlat: 1.77e6
            }),
            1 // firstId
        );
        policy = new AutoReloadPolicy();
        vm.prank(account);
        policy.onInstall(
            abi.encodePacked(
                ID,
                abi.encode(
                    address(escrow),
                    CARD,
                    uint128(50e6),
                    uint128(150e6),
                    uint128(MAX_PER_RELOAD),
                    uint128(DAILY_CAP),
                    uint48(block.timestamp + 30 days)
                )
            )
        );
        usdc.mint(account, 10_000e6);
        vm.prank(account);
        usdc.approve(address(escrow), type(uint256).max); // what the auto-reload install approves
    }

    /// What the EntryPoint and Kernel do with a session-key UserOp: validate it with the policy (and its validity
    /// window), then make the one call from the account.
    function _sessionReload(uint256 amount, uint256 maxTotal)
        internal
        returns (bool validated, bool ok, bytes memory ret)
    {
        bytes memory openCall =
            abi.encodeWithSelector(ReloadEscrow.open.selector, CARD, amount, maxTotal, keccak256(abi.encode(refs++)));
        PackedUserOperation memory op;
        op.sender = account;
        op.callData = abi.encodeWithSelector(EXECUTE, bytes32(0), abi.encodePacked(address(escrow), uint256(0), openCall));
        op.signature = abi.encode(today);
        vm.prank(account);
        uint256 vd = policy.checkUserOpPolicy(ID, op);
        if (vd & 1 == 1) return (false, false, "");
        assertLe(vd >> 208, block.timestamp); // validAfter
        assertGe((vd >> 160) & type(uint48).max, block.timestamp); // validUntil
        vm.prank(account);
        (ok, ret) = address(escrow).call(openCall);
        return (true, ok, ret);
    }

    function test_attack_inflatedEscrowCostsStayWithinTheUsersCaps() public {
        ReloadEscrow.Config memory c = escrow.config();
        c.minReload = 1;
        c.costFlat = escrow.MAX_COST_FLAT();
        c.costBps = escrow.MAX_COST_BPS();
        c.feeBps = escrow.MAX_FEE_BPS();
        vm.prank(escrowAdmin);
        escrow.proposeConfig(c);
        vm.warp(block.timestamp + 48 hours);
        escrow.executeConfig();
        today = block.timestamp / 1 days;
        uint256 before = usdc.balanceOf(account);
        (,, uint256 inflated) = escrow.quote(1);
        assertEq(inflated, 100_000_003); // 1 + (1 + $100) + 1

        // A reload of 1 unit signed for at most 1 unit passes the policy but takes nothing: open reverts.
        (bool validated, bool ok, bytes memory ret) = _sessionReload(1, 1);
        assertTrue(validated);
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(ReloadEscrow.TotalAboveMax.selector, inflated, 1));
        assertEq(usdc.balanceOf(account), before);

        // A maximum that covers the inflated cost is bounded by maxPerReload, then by dailyCap.
        uint256 opened;
        for (uint256 i = 0; i < 6; i++) {
            uint256[3] memory amounts = [uint256(1), 41e6, 1];
            uint256[3] memory maxes = [inflated, MAX_PER_RELOAD, MAX_PER_RELOAD + 1];
            for (uint256 j = 0; j < 3; j++) {
                uint256 b = usdc.balanceOf(account);
                (validated, ok,) = _sessionReload(amounts[j], maxes[j]);
                uint256 pulled = b - usdc.balanceOf(account);
                assertLe(pulled, maxes[j]);
                assertLe(pulled, MAX_PER_RELOAD);
                if (validated && ok) opened++;
            }
        }
        uint256 left = before - usdc.balanceOf(account);
        assertEq(opened, 2); // 1 (the reverted open still counts) + 2 * 100_000_003 <= 250e6; a third does not fit
        assertEq(left, 2 * inflated);
        assertLe(left, DAILY_CAP);
        assertLe(policy.rules(ID, account).spent, DAILY_CAP);
        assertEq(policy.remaining(ID, account, today), DAILY_CAP - 1 - 2 * inflated);
    }
}

contract SessionKeySignerTest is Test {
    SessionKeySigner internal signer;
    address internal account = makeAddr("account");
    bytes32 internal constant ID = bytes32(bytes4(0x5a17a710));
    uint256 internal keyPk = 0xA11CE;
    address internal key;

    function setUp() public {
        signer = new SessionKeySigner();
        key = vm.addr(keyPk);
        vm.prank(account);
        signer.onInstall(abi.encodePacked(ID, key));
    }

    function _sig(uint256 pk, bytes32 hash) internal pure returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _check(bytes memory sig, bytes32 hash) internal returns (uint256) {
        PackedUserOperation memory op;
        op.sender = account;
        op.signature = sig;
        vm.prank(account);
        return signer.checkUserOpSignature(ID, op, hash);
    }

    function test_install_and_types() public {
        assertEq(signer.keys(ID, account), key);
        assertTrue(signer.isInitialized(account));
        assertTrue(signer.isModuleType(6));
        assertFalse(signer.isModuleType(5));
        vm.startPrank(account);
        vm.expectRevert(abi.encodeWithSelector(IModule.AlreadyInitialized.selector, account));
        signer.onInstall(abi.encodePacked(ID, key));
        bytes32 id2 = bytes32(bytes4(0x00000002));
        vm.expectRevert(SessionKeySigner.InvalidKey.selector);
        signer.onInstall(abi.encodePacked(id2, address(0)));
        vm.expectRevert(SessionKeySigner.InvalidKey.selector);
        signer.onInstall(abi.encodePacked(id2, key, uint8(1)));
        vm.stopPrank();
    }

    function test_validSignatureOnlyFromTheSessionKey() public {
        bytes32 h = keccak256("userOpHash");
        assertEq(_check(_sig(keyPk, h), h), 0);
        assertEq(_check(_sig(0xB0B, h), h), 1); // another key
        assertEq(_check(_sig(keyPk, keccak256("other op")), h), 1); // signature for another operation
        assertEq(_check(hex"1234", h), 1); // malformed
    }

    function test_uninstall() public {
        vm.prank(account);
        signer.onUninstall(abi.encodePacked(ID));
        assertFalse(signer.isInitialized(account));
        bytes32 h = keccak256("userOpHash");
        assertEq(_check(_sig(keyPk, h), h), 1);
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(IModule.NotInitialized.selector, account));
        signer.onUninstall(abi.encodePacked(ID));
    }

    function test_neverValidatesErc1271() public view {
        assertEq(signer.checkSignature(ID, account, keccak256("x"), ""), bytes4(0xffffffff));
    }
}
