// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BurnRouter} from "../src/BurnRouter.sol";
import {CashbackDistributor} from "../src/CashbackDistributor.sol";
import {FeeSplitter} from "../src/FeeSplitter.sol";
import {NumberRegistry} from "../src/NumberRegistry.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {ZELTStaking} from "../src/ZELTStaking.sol";
import {MockZELT} from "../src/test-tokens/MockZELT.sol";

/// @notice Deploys the M2/M3 contracts to Robinhood Chain testnet 46630 and writes their addresses to
/// contracts/deployments/46630.json (read by packages/chain).
///
///   cd contracts && forge script script/DeployTestnet.s.sol --rpc-url robinhood_testnet --broadcast
///
/// Needs ZELTO_TESTNET_RELAYER_KEY in the environment. On testnet the relayer holds every role (admin, filler,
/// pauser, publisher, keeper) and is the treasury and settlement address. Mainnet uses a fresh multisig instead.
/// The burn router gets the stand-in ZELT but no swap adapter: as before a real graduation, its USDC accumulates.
contract DeployTestnet is Script {
    IERC20 internal constant TUSDC = IERC20(0x146057d39A96c25fAEc6476c9057e2846b03bE84);

    function run() external {
        require(block.chainid == 46630, "Robinhood testnet only");
        uint256 pk = vm.envUint("ZELTO_TESTNET_RELAYER_KEY");
        address ops = vm.addr(pk);
        // Ask the RPC: on Arbitrum Orbit chains the EVM's block number is the parent chain's, not the L2's.
        uint256 startBlock = _rpcBlockNumber();

        vm.startBroadcast(pk);
        MockZELT zelt = new MockZELT();
        CashbackDistributor distributor = new CashbackDistributor(TUSDC, ops, ops);
        ZELTStaking staking = new ZELTStaking(
            TUSDC,
            address(distributor),
            ops,
            ZELTStaking.Tiers({tier1: 1_000e18, tier2: 10_000e18, tier3: 100_000e18})
        );
        BurnRouter burnRouter = new BurnRouter(TUSDC, ops, ops);
        FeeSplitter splitter = new FeeSplitter(TUSDC, address(distributor), ops, address(staking), address(burnRouter));
        ReloadEscrow escrow = new ReloadEscrow(
            TUSDC,
            ops,
            address(splitter),
            ops,
            ReloadEscrow.Config({
                minReload: 5e6, // izipay top-ups start at $5
                perReload: 500e6,
                perAccountDay: 1_000e6,
                globalDay: 100_000e6,
                timeout: 5 minutes, // testnet: short, so the refund path can be proven quickly (mainnet 15 min)
                feeBps: 150,
                costBps: 310,
                costFlat: 1.77e6
            }),
            1 // firstId
        );
        NumberRegistry registry = new NumberRegistry();
        escrow.grantRole(escrow.FILLER_ROLE(), ops);
        escrow.grantRole(escrow.PAUSER_ROLE(), ops);
        staking.setZelt(IERC20(address(zelt)));
        burnRouter.setZelt(IERC20(address(zelt)));
        vm.stopBroadcast();

        string memory k = "deployment";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "startBlock", startBlock);
        vm.serializeAddress(k, "operator", ops);
        vm.serializeAddress(k, "usdc", address(TUSDC));
        vm.serializeAddress(k, "zelt", address(zelt));
        vm.serializeAddress(k, "reloadEscrow", address(escrow));
        vm.serializeAddress(k, "feeSplitter", address(splitter));
        vm.serializeAddress(k, "cashbackDistributor", address(distributor));
        vm.serializeAddress(k, "zeltStaking", address(staking));
        vm.serializeAddress(k, "burnRouter", address(burnRouter));
        string memory json = vm.serializeAddress(k, "numberRegistry", address(registry));
        // DEPLOYMENTS_FILE lets a local deploy (anvil clone) write elsewhere than the committed testnet record.
        vm.writeJson(json, vm.envOr("DEPLOYMENTS_FILE", string("deployments/46630.json")));
    }

    function _rpcBlockNumber() internal returns (uint256 n) {
        bytes memory raw = vm.rpc("eth_blockNumber", "[]");
        for (uint256 i = 0; i < raw.length; i++) {
            n = (n << 8) | uint8(raw[i]);
        }
    }
}
