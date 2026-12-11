// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BurnRouter} from "../../src/BurnRouter.sol";
import {CashbackDistributor} from "../../src/CashbackDistributor.sol";
import {FeeSplitter} from "../../src/FeeSplitter.sol";
import {NumberRegistry} from "../../src/NumberRegistry.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {UniswapV2Adapter, IUniswapV2Pair} from "../../src/UniswapV2Adapter.sol";
import {ZELTStaking} from "../../src/ZELTStaking.sol";
import {MockUSDC} from "../../src/test-tokens/MockUSDC.sol";
import {MockBurnableToken} from "../mocks/MockTokens.sol";
import {MockUniswapV2Pair} from "../mocks/MockSwap.sol";
import {Merkle4} from "../utils/Merkle4.sol";

/// @notice End-to-end fee flow on a fork of Robinhood Chain testnet 46630, against the tUSDC deployed there by M1.
/// Runs only with FORK_TESTS=1 (needs the public testnet RPC); skipped otherwise.
contract FeeFlowForkTest is Test {
    MockUSDC internal constant TUSDC = MockUSDC(0x146057d39A96c25fAEc6476c9057e2846b03bE84);

    address internal multisig = makeAddr("multisig");
    address internal publisher = makeAddr("publisher");
    address internal filler = makeAddr("filler");
    address internal keeper = makeAddr("keeper");
    address internal treasury = makeAddr("treasury");
    address internal settlement = makeAddr("settlement");
    address internal alice = makeAddr("alice");

    ReloadEscrow internal escrow;
    FeeSplitter internal splitter;
    CashbackDistributor internal distributor;
    ZELTStaking internal staking;
    BurnRouter internal burnRouter;
    NumberRegistry internal registry;

    function setUp() public {
        if (!vm.envOr("FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.rpcUrl("robinhood_testnet"));
        assertEq(block.chainid, 46630);
        assertGt(address(TUSDC).code.length, 0, "tUSDC not deployed on 46630");

        IERC20 usdc = IERC20(address(TUSDC));
        distributor = new CashbackDistributor(usdc, multisig, publisher);
        staking = new ZELTStaking(
            usdc,
            address(distributor),
            multisig,
            ZELTStaking.Tiers({tier1: 1_000e18, tier2: 10_000e18, tier3: 100_000e18})
        );
        burnRouter = new BurnRouter(usdc, multisig, keeper);
        splitter = new FeeSplitter(usdc, address(distributor), treasury, address(staking), address(burnRouter));
        escrow = new ReloadEscrow(
            usdc,
            settlement,
            address(splitter),
            multisig,
            ReloadEscrow.Config({
                minReload: 10e6,
                perReload: 500e6,
                perAccountDay: 1_000e6,
                globalDay: 50_000e6,
                timeout: 15 minutes,
                feeBps: 150,
                costBps: 0,
                costFlat: 0
            }),
            1 // firstId
        );
        registry = new NumberRegistry();
        vm.startPrank(multisig);
        escrow.grantRole(escrow.FILLER_ROLE(), filler);
        vm.stopPrank();
    }

    function test_fork_feeFlowEndToEnd() public {
        // 1. reload: alice opens 400 tUSDC (fee 6 tUSDC); the filler fills it
        TUSDC.mint(alice, 1_000e6);
        vm.startPrank(alice);
        TUSDC.approve(address(escrow), type(uint256).max);
        uint256 id = escrow.open(keccak256("card-alice"), 400e6, 406e6, keccak256("order-1"));
        vm.stopPrank();
        vm.prank(filler);
        escrow.fill(id, keccak256("provider-ref-1"));
        assertEq(TUSDC.balanceOf(settlement), 400e6);
        assertEq(TUSDC.balanceOf(address(splitter)), 6e6);

        // 2. split 80/10/5/5
        splitter.distribute();
        assertEq(TUSDC.balanceOf(address(distributor)), 4.8e6);
        assertEq(TUSDC.balanceOf(treasury), 0.6e6);
        assertEq(TUSDC.balanceOf(address(staking)), 0.3e6);
        assertEq(TUSDC.balanceOf(address(burnRouter)), 0.3e6);

        // 3. perk funds go to the distributor only
        staking.forwardPerkFunds();
        assertEq(TUSDC.balanceOf(address(distributor)), 5.1e6);

        // 4. weekly cashback: post, wait out the challenge window, claim
        address[4] memory who = [alice, makeAddr("bob"), makeAddr("carol"), makeAddr("dave")];
        uint256[4] memory amt = [uint256(2e6), 1.5e6, 1e6, 0.5e6];
        bytes32[4] memory leaves;
        for (uint256 i = 0; i < 4; i++) {
            leaves[i] = distributor.leaf(1, who[i], amt[i]);
        }
        vm.prank(publisher);
        distributor.post(1, Merkle4.root(leaves), 5e6);
        vm.warp(block.timestamp + 24 hours);
        uint256 before = TUSDC.balanceOf(alice);
        distributor.claim(1, alice, 2e6, Merkle4.proof(leaves, 0));
        assertEq(TUSDC.balanceOf(alice), before + 2e6);
        assertEq(distributor.available(), 0.1e6);

        // 5. pay-a-user number
        vm.prank(alice);
        uint32 number = registry.register(42);
        assertTrue(registry.isValid(number));
        assertEq(registry.resolve(number), alice);

        // 6. ZELT launches (stand-in token); staking opens and tiers apply
        MockBurnableToken zelt = new MockBurnableToken();
        vm.prank(multisig);
        staking.setZelt(IERC20(address(zelt)));
        zelt.mint(alice, 20_000e18);
        vm.startPrank(alice);
        zelt.approve(address(staking), type(uint256).max);
        staking.stake(10_000e18, uint64(block.timestamp + 60 days));
        vm.stopPrank();
        assertEq(staking.tierOf(alice), 2);

        // 7. ZELT graduates to a pool; the burn router buys and burns with its accumulated USDC
        MockUniswapV2Pair pair = new MockUniswapV2Pair(address(TUSDC), address(zelt));
        TUSDC.mint(address(pair), 1_000e6);
        zelt.mint(address(pair), 100_000e18);
        pair.sync();
        UniswapV2Adapter adapter =
            new UniswapV2Adapter(IUniswapV2Pair(address(pair)), address(TUSDC), address(zelt), 30);
        vm.startPrank(multisig);
        burnRouter.setZelt(IERC20(address(zelt)));
        burnRouter.setAdapter(adapter);
        vm.stopPrank();
        uint256 supply = zelt.totalSupply();
        vm.prank(keeper);
        uint256 burned = burnRouter.buyAndBurn(0.3e6, 0);
        assertGt(burned, 0);
        assertEq(zelt.totalSupply(), supply - burned);
        assertEq(TUSDC.balanceOf(address(burnRouter)), 0);
    }
}
