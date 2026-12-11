// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {RedeployReload} from "../script/RedeployReload.s.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {AutoReloadPolicy} from "../src/autoreload/AutoReloadPolicy.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";

/// @notice The Task 12b redeploy script, run in-process against throwaway records (no RPC, nothing broadcast). Records
/// live under deployments/local-*.json, which .gitignore covers; each test uses its own file, so tests can run in
/// parallel, and setUp removes a file a failed run left behind.
contract RedeployReloadTest is Test {
    uint256 internal constant PK = 0xA11CE;
    address internal ops;
    address internal splitter = makeAddr("feeSplitter");
    address internal carol = makeAddr("carol");
    MockUSDC internal usdc;
    ReloadEscrow internal old;
    RedeployReload internal script;

    function _config() internal pure returns (ReloadEscrow.Config memory) {
        return ReloadEscrow.Config({
            minReload: 5e6,
            perReload: 500e6,
            perAccountDay: 1_000e6,
            globalDay: 100_000e6,
            timeout: 5 minutes,
            feeBps: 150,
            costBps: 310,
            costFlat: 1.77e6
        });
    }

    function setUp() public {
        ops = vm.addr(PK);
        usdc = new MockUSDC();
        old = new ReloadEscrow(IERC20(address(usdc)), ops, splitter, ops, _config(), 1);
        vm.startPrank(ops);
        old.grantRole(old.FILLER_ROLE(), ops);
        old.grantRole(old.PAUSER_ROLE(), ops);
        vm.stopPrank();
        // the old escrow has taken orders 1..3, still open; carol keeps an unlimited allowance to it
        usdc.mint(carol, 1_000e6);
        vm.startPrank(carol);
        usdc.approve(address(old), type(uint256).max);
        for (uint256 i = 1; i <= 3; i++) {
            (,, uint256 t) = old.quote(50e6);
            old.open(keccak256("card"), 50e6, t, keccak256(abi.encode(i)));
        }
        vm.stopPrank();
        assertEq(old.nextId(), 4);
        vm.setEnv("ZELTO_TESTNET_RELAYER_KEY", vm.toString(PK));
        script = new RedeployReload();
    }

    function _record(string memory file) internal returns (string memory) {
        if (vm.exists(file)) vm.removeFile(file); // left behind by a failed run
        string memory k = file;
        vm.serializeAddress(k, "usdc", address(usdc));
        vm.serializeAddress(k, "feeSplitter", splitter);
        vm.serializeAddress(k, "sessionKeySigner", makeAddr("signer"));
        vm.serializeAddress(k, "autoReloadPolicy", makeAddr("oldPolicy"));
        vm.writeJson(vm.serializeAddress(k, "reloadEscrow", address(old)), file);
        return file;
    }

    function _refundAll() internal {
        vm.warp(block.timestamp + 5 minutes);
        for (uint256 id = 1; id <= 3; id++) {
            old.refund(id); // permissionless after the deadline
        }
        assertEq(old.openTotal(), 0);
    }

    function test_redeploy_pausesThenCopiesTheEscrowAndRecordsTheNewAddresses() public {
        string memory file = _record("deployments/local-test-redeploy-reload-1.json");

        // pass 1: only pauses the old escrow; nothing is deployed or recorded
        script.runWith(file);
        assertTrue(old.paused());
        string memory json = vm.readFile(file);
        assertEq(vm.parseJsonAddress(json, ".reloadEscrow"), address(old));
        assertEq(vm.parseJsonAddress(json, ".autoReloadPolicy"), makeAddr("oldPolicy"));
        assertFalse(vm.keyExistsJson(json, ".previousReloadEscrow"));

        // pass 2: deploys, firstId = the paused escrow's nextId
        script.runWith(file);
        json = vm.readFile(file);
        vm.removeFile(file);

        ReloadEscrow escrow = ReloadEscrow(vm.parseJsonAddress(json, ".reloadEscrow"));
        AutoReloadPolicy policy = AutoReloadPolicy(vm.parseJsonAddress(json, ".autoReloadPolicy"));
        assertTrue(address(escrow) != address(old));
        assertEq(vm.parseJsonAddress(json, ".previousReloadEscrow"), address(old));
        assertGt(address(escrow).code.length, 0);
        assertGt(address(policy).code.length, 0);
        assertEq(vm.parseJsonAddress(json, ".sessionKeySigner"), makeAddr("signer")); // untouched
        assertEq(vm.parseJsonAddress(json, ".feeSplitter"), splitter);

        // same constructor arguments and config, same roles
        assertEq(address(escrow.usdc()), address(usdc));
        assertEq(escrow.settlement(), ops);
        assertEq(escrow.feeRecipient(), splitter);
        assertEq(abi.encode(escrow.config()), abi.encode(_config()));
        assertTrue(escrow.hasRole(escrow.DEFAULT_ADMIN_ROLE(), ops));
        assertTrue(escrow.hasRole(escrow.FILLER_ROLE(), ops));
        assertTrue(escrow.hasRole(escrow.PAUSER_ROLE(), ops));
        assertFalse(escrow.paused());
        assertEq(escrow.nextId(), old.nextId()); // firstId = the old escrow's nextId, read after the pause

        // the new escrow is the maxTotal one, and its ids continue the old escrow's
        address alice = makeAddr("alice");
        usdc.mint(alice, 1_000e6);
        (,, uint256 total) = escrow.quote(100e6);
        vm.startPrank(alice);
        usdc.approve(address(escrow), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.TotalAboveMax.selector, total, total - 1));
        escrow.open(keccak256("card"), 100e6, total - 1, keccak256("order"));
        uint256 id = escrow.open(keccak256("card"), 100e6, total, keccak256("order"));
        vm.stopPrank();
        assertEq(id, 4); // no collision in reload_orders
    }

    function test_retire_refusesWithOpenOrders_thenLeavesTheOldEscrowDeadForGood() public {
        string memory file = _record("deployments/local-test-redeploy-reload-2.json");
        script.runWith(file); // pass 1: pause
        script.runWith(file); // pass 2: deploy
        ReloadEscrow escrow = ReloadEscrow(vm.parseJsonAddress(vm.readFile(file), ".reloadEscrow"));

        // pass 3 refuses while the old escrow holds open orders
        vm.expectRevert(bytes("the old escrow still has open orders: wait for fills or refunds"));
        script.runWith(file);
        assertTrue(old.hasRole(old.DEFAULT_ADMIN_ROLE(), ops));

        // a config proposed before retirement must not survive it
        ReloadEscrow.Config memory inflated = _config();
        inflated.costFlat = 100e6;
        vm.prank(ops);
        old.proposeConfig(inflated);

        _refundAll();
        script.runWith(file); // pass 3: retire
        bytes32 admin = old.DEFAULT_ADMIN_ROLE();
        assertFalse(old.hasRole(admin, ops));
        assertFalse(old.hasRole(old.PAUSER_ROLE(), ops));
        assertFalse(old.hasRole(old.FILLER_ROLE(), ops));
        assertTrue(old.paused());
        (, uint64 eta) = old.pendingConfig();
        assertEq(eta, 0); // the pending config was cancelled

        // nobody can unpause, change the config, or hand out roles again
        vm.startPrank(ops);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, ops, admin));
        old.unpause();
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, ops, admin));
        old.proposeConfig(inflated);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, ops, admin));
        old.grantRole(admin, ops);
        vm.stopPrank();
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(ReloadEscrow.NoPendingConfig.selector);
        old.executeConfig();
        assertEq(abi.encode(old.config()), abi.encode(_config()));

        // carol's unlimited allowance to the old escrow can no longer be used
        uint256 before = usdc.balanceOf(carol);
        (,, uint256 t) = old.quote(50e6);
        vm.prank(carol);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        old.open(keccak256("card"), 50e6, t, keccak256("late"));
        assertEq(usdc.balanceOf(carol), before);
        assertEq(usdc.balanceOf(address(old)), 0);

        // later runs do nothing, and never touch the new escrow
        string memory json = vm.readFile(file);
        script.runWith(file);
        assertEq(vm.readFile(file), json);
        assertFalse(escrow.paused());
        assertTrue(escrow.hasRole(escrow.DEFAULT_ADMIN_ROLE(), ops));
        vm.removeFile(file);
    }

    function test_retire_refusesWhenTheRecordedNewEscrowIsMissingOrDoesNotContinueTheIds() public {
        string memory file = _record("deployments/local-test-redeploy-reload-3.json");
        script.runWith(file); // pass 1
        script.runWith(file); // pass 2
        _refundAll();
        address real = vm.parseJsonAddress(vm.readFile(file), ".reloadEscrow");

        // a failed pass-2 broadcast: the record names an address with no code
        vm.writeJson(vm.toString(makeAddr("neverDeployed")), file, ".reloadEscrow");
        vm.expectRevert(bytes("the recorded new escrow has no code: redo pass 2 before retiring"));
        script.runWith(file);
        assertTrue(old.hasRole(old.DEFAULT_ADMIN_ROLE(), ops)); // not retired

        // a record naming an escrow whose ids start below the old one's
        ReloadEscrow stale = new ReloadEscrow(IERC20(address(usdc)), ops, splitter, ops, _config(), 1);
        vm.writeJson(vm.toString(address(stale)), file, ".reloadEscrow");
        vm.expectRevert(bytes("the recorded new escrow does not continue the old ids"));
        script.runWith(file);
        assertTrue(old.hasRole(old.DEFAULT_ADMIN_ROLE(), ops));

        // the real record retires normally
        vm.writeJson(vm.toString(real), file, ".reloadEscrow");
        script.runWith(file);
        assertFalse(old.hasRole(old.DEFAULT_ADMIN_ROLE(), ops));
        vm.removeFile(file);
    }
}
