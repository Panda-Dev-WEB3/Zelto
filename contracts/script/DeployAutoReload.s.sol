// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {AutoReloadPolicy} from "../src/autoreload/AutoReloadPolicy.sol";
import {SessionKeySigner} from "../src/autoreload/SessionKeySigner.sol";

/// @notice Deploys the auto-reload permission modules (stateless singletons, shared by every account) and adds their
/// addresses to an existing deployment record.
///
///   cd contracts && forge script script/DeployAutoReload.s.sol --rpc-url robinhood_testnet --broadcast
///
/// Needs ZELTO_TESTNET_RELAYER_KEY; DEPLOYMENTS_FILE selects the record (default deployments/46630.json).
contract DeployAutoReload is Script {
    function run() external {
        uint256 pk = vm.envUint("ZELTO_TESTNET_RELAYER_KEY");
        string memory file = vm.envOr("DEPLOYMENTS_FILE", string("deployments/46630.json"));
        vm.startBroadcast(pk);
        AutoReloadPolicy policy = new AutoReloadPolicy();
        SessionKeySigner signer = new SessionKeySigner();
        vm.stopBroadcast();
        vm.writeJson(vm.toString(address(policy)), file, ".autoReloadPolicy");
        vm.writeJson(vm.toString(address(signer)), file, ".sessionKeySigner");
    }
}
