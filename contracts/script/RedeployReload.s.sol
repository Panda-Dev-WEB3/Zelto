// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {AutoReloadPolicy} from "../src/autoreload/AutoReloadPolicy.sol";

/// @notice M9a Task 12b: replaces ReloadEscrow (open now takes the account's signed maxTotal) and AutoReloadPolicy (caps
/// count maxTotal) in an existing deployment record, then retires the old escrow for good. Run the same command until
/// it says it is done; each run does one step, chosen from the record and the chain:
///
///   cd contracts && forge script script/RedeployReload.s.sol --rpc-url robinhood_testnet --broadcast
///
/// Pass 1 (the record has no `previousReloadEscrow`, its escrow is not paused): pauses that escrow, then stops. It
///   stops taking new orders; fill and refund of its open orders keep working.
/// Pass 2 (same, the escrow paused on chain): reads its nextId and deploys the new escrow with firstId = that nextId,
///   so order ids never repeat across the two escrows (reload_orders is keyed by the order id alone). The new escrow
///   copies the old one's constructor arguments and current config (USDC, settlement, fee recipient = the recorded
///   FeeSplitter, admin = the relayer) and gets FILLER_ROLE and PAUSER_ROLE for the relayer, as DeployTestnet does.
///   Also deploys the new AutoReloadPolicy. Records `reloadEscrow`, `autoReloadPolicy` and `previousReloadEscrow`.
/// Pass 3 (the record has `previousReloadEscrow`): retires the old escrow, and refuses while it holds open orders
///   (openTotal != 0) or unless the recorded new `reloadEscrow` has code and its nextId is at least the old one's
///   (a failed pass-2 broadcast leaves a record naming contracts that were never deployed). Cancels any pending config, then the relayer renounces FILLER_ROLE, PAUSER_ROLE and
///   DEFAULT_ADMIN_ROLE. The old escrow stays paused, its config frozen, with nobody able to change either. This step
///   is required: accounts that do not turn auto-reload on again keep a permission bound to the old policy (which caps
///   the amount only) and an unlimited allowance to the old escrow, and an admin able to unpause and raise its costs
///   could drain them.
/// Later runs: nothing to do. No run ever pauses or replaces the escrow recorded by pass 2.
///
/// Two passes for the pause and the deploy because forge script fixes every transaction's arguments during its
/// simulation: in one pass nextId would be read before the pause is mined, and an open landing in between would reuse
/// an id. The record is written only by a broadcast (or a test), never by a dry run.
///
/// Needs ZELTO_TESTNET_RELAYER_KEY; DEPLOYMENTS_FILE selects the record (default deployments/46630.json).
/// Accounts with auto-reload installed keep a permission bound to the old escrow and policy: they must turn
/// auto-reload on again.
contract RedeployReload is Script {
    function run() external {
        runWith(vm.envOr("DEPLOYMENTS_FILE", string("deployments/46630.json")));
    }

    /// One step on the record in `file` (tests pass their own file).
    function runWith(string memory file) public {
        uint256 pk = vm.envUint("ZELTO_TESTNET_RELAYER_KEY");
        address ops = vm.addr(pk);
        string memory json = vm.readFile(file);

        if (vm.keyExistsJson(json, ".previousReloadEscrow")) {
            _retire(
                pk,
                ops,
                ReloadEscrow(vm.parseJsonAddress(json, ".previousReloadEscrow")),
                vm.parseJsonAddress(json, ".reloadEscrow")
            );
            return;
        }

        ReloadEscrow old = ReloadEscrow(vm.parseJsonAddress(json, ".reloadEscrow"));
        // The old escrow's ABI for these views is unchanged.
        ReloadEscrow.Config memory c = old.config();
        IERC20 usdc = old.usdc();
        address settlement = old.settlement();
        address feeRecipient = old.feeRecipient();
        require(address(usdc) == vm.parseJsonAddress(json, ".usdc"), "old escrow: unexpected USDC");
        require(
            feeRecipient == vm.parseJsonAddress(json, ".feeSplitter"),
            "old escrow: fee recipient is not the FeeSplitter"
        );
        require(old.hasRole(old.DEFAULT_ADMIN_ROLE(), ops), "the relayer is not the old escrow's admin");

        if (!old.paused()) {
            require(old.hasRole(old.PAUSER_ROLE(), ops), "the relayer cannot pause the old escrow");
            vm.startBroadcast(pk);
            old.pause();
            vm.stopBroadcast();
            console.log("pass 1: paused the old escrow. Run the script again to deploy.");
            return;
        }

        // The old escrow is paused on chain: its nextId can no longer change.
        uint256 firstId = old.nextId();
        vm.startBroadcast(pk);
        ReloadEscrow escrow = new ReloadEscrow(usdc, settlement, feeRecipient, ops, c, firstId);
        escrow.grantRole(escrow.FILLER_ROLE(), ops);
        escrow.grantRole(escrow.PAUSER_ROLE(), ops);
        AutoReloadPolicy policy = new AutoReloadPolicy();
        vm.stopBroadcast();

        if (_writes()) {
            vm.writeJson(vm.toString(address(old)), file, ".previousReloadEscrow");
            vm.writeJson(vm.toString(address(escrow)), file, ".reloadEscrow");
            vm.writeJson(vm.toString(address(policy)), file, ".autoReloadPolicy");
        }
        console.log("pass 2: deployed the new escrow and policy, first order id", firstId);
        console.log("Once the old escrow has no open orders, run the script again to retire it (required).");
    }

    /// Pass 3: leaves the old escrow paused for good, with nobody able to unpause it, change its config or fill.
    function _retire(uint256 pk, address ops, ReloadEscrow old, address newEscrow) internal {
        if (!old.hasRole(old.DEFAULT_ADMIN_ROLE(), ops)) {
            require(!old.hasRole(old.PAUSER_ROLE(), ops) && !old.hasRole(old.FILLER_ROLE(), ops), "partly retired");
            console.log("nothing to do: the old escrow is already retired.");
            return;
        }
        // Pass 2 writes the record while it simulates, before its transactions are mined: if that broadcast failed, the
        // record names a replacement that does not exist, and retiring now would leave no escrow at all.
        require(newEscrow.code.length > 0, "the recorded new escrow has no code: redo pass 2 before retiring");
        require(
            ReloadEscrow(newEscrow).nextId() >= old.nextId(), "the recorded new escrow does not continue the old ids"
        );
        require(old.paused(), "the old escrow is not paused");
        require(old.openTotal() == 0, "the old escrow still has open orders: wait for fills or refunds");
        (, uint64 eta) = old.pendingConfig();
        vm.startBroadcast(pk);
        if (eta != 0) old.cancelConfig();
        old.renounceRole(old.FILLER_ROLE(), ops);
        old.renounceRole(old.PAUSER_ROLE(), ops);
        old.renounceRole(old.DEFAULT_ADMIN_ROLE(), ops); // last: cancelConfig needs it
        vm.stopBroadcast();
        console.log("pass 3: retired the old escrow (paused, config frozen, no roles held by the relayer).");
    }

    /// The record changes only on a real broadcast (or in a test), never in a dry run.
    function _writes() internal view returns (bool) {
        return vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume)
            || vm.isContext(VmSafe.ForgeContext.TestGroup);
    }
}
