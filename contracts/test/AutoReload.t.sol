// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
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
    bytes4 internal constant OPEN = bytes4(keccak256("open(bytes32,uint256,bytes32)"));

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

    function _openCall(bytes32 cardRef, uint256 amount) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(OPEN, cardRef, amount, keccak256("order"));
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

    function testFuzz_dayTotalNeverExceedsCap(uint256[6] memory amounts) public {
        uint256 total;
        for (uint256 i = 0; i < amounts.length; i++) {
            uint256 a = bound(amounts[i], 1, 100e6);
            uint256 vd = _reload(a, today);
            if (vd == 1) {
                assertGt(total + a, 250e6);
            } else {
                total += a;
            }
        }
        assertLe(total, 250e6);
        assertEq(policy.rules(ID, account).spent, total);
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
