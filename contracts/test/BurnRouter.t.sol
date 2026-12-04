// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BurnRouter} from "../src/BurnRouter.sol";
import {UniswapV2Adapter, IUniswapV2Pair} from "../src/UniswapV2Adapter.sol";
import {IZeltSwapAdapter} from "../src/interfaces/IZeltSwapAdapter.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";
import {MockBurnableToken, MockToken} from "./mocks/MockTokens.sol";
import {MisbehavingAdapter, MockSilentToken, MockUniswapV2Pair} from "./mocks/MockSwap.sol";

contract BurnRouterTest is Test {
    MockUSDC internal usdc;
    MockBurnableToken internal zelt;
    MockUniswapV2Pair internal pair;
    UniswapV2Adapter internal adapter;
    BurnRouter internal router;

    address internal admin = makeAddr("admin");
    address internal keeper = makeAddr("keeper");
    address internal stranger = makeAddr("stranger");
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    function _pool(address zeltToken, uint256 usdcReserve, uint256 zeltReserve) internal returns (MockUniswapV2Pair p) {
        p = new MockUniswapV2Pair(address(usdc), zeltToken);
        usdc.mint(address(p), usdcReserve);
        MockToken(zeltToken).mint(address(p), zeltReserve);
        p.sync();
    }

    function setUp() public {
        usdc = new MockUSDC();
        zelt = new MockBurnableToken();
        // 1 ZELT = 0.01 USDC: 100,000 USDC vs 10,000,000 ZELT
        pair = _pool(address(zelt), 100_000e6, 10_000_000e18);
        adapter = new UniswapV2Adapter(IUniswapV2Pair(address(pair)), address(usdc), address(zelt), 30);
        router = new BurnRouter(IERC20(address(usdc)), admin, keeper);
        vm.startPrank(admin);
        router.setZelt(IERC20(address(zelt)));
        router.setAdapter(adapter);
        vm.stopPrank();
        usdc.mint(address(router), 1_000e6);
    }

    // ---------------------------------------------------------------- setup rules

    function test_constructor_revertsOnZero() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(BurnRouter.ZeroAddress.selector);
        new BurnRouter(IERC20(address(0)), admin, keeper);
        vm.expectRevert(BurnRouter.ZeroAddress.selector);
        new BurnRouter(u, address(0), keeper);
        vm.expectRevert(BurnRouter.ZeroAddress.selector);
        new BurnRouter(u, admin, address(0));
    }

    function test_setZeltAndAdapter_rules() public {
        BurnRouter r = new BurnRouter(IERC20(address(usdc)), admin, keeper);
        bytes32 role = r.DEFAULT_ADMIN_ROLE();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role));
        r.setZelt(IERC20(address(zelt)));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role));
        r.setAdapter(adapter);

        vm.startPrank(admin);
        vm.expectRevert(BurnRouter.ZeltNotSet.selector);
        r.setAdapter(adapter);
        vm.expectRevert(BurnRouter.InvalidToken.selector);
        r.setZelt(IERC20(address(0)));
        vm.expectRevert(BurnRouter.InvalidToken.selector);
        r.setZelt(IERC20(address(usdc)));
        vm.expectEmit(address(r));
        emit BurnRouter.ZeltSet(address(zelt));
        r.setZelt(IERC20(address(zelt)));
        vm.expectRevert(BurnRouter.AlreadySet.selector);
        r.setZelt(IERC20(address(zelt)));

        // adapter for another token pair is refused
        MockToken other = new MockToken("Other", "OTH");
        MockUniswapV2Pair otherPair = _pool(address(other), 1e6, 1e18);
        UniswapV2Adapter wrongZelt =
            new UniswapV2Adapter(IUniswapV2Pair(address(otherPair)), address(usdc), address(other), 30);
        vm.expectRevert(BurnRouter.InvalidAdapter.selector);
        r.setAdapter(wrongZelt);
        MockUniswapV2Pair zeltOtherPair = new MockUniswapV2Pair(address(other), address(zelt));
        UniswapV2Adapter wrongUsdc =
            new UniswapV2Adapter(IUniswapV2Pair(address(zeltOtherPair)), address(other), address(zelt), 30);
        vm.expectRevert(BurnRouter.InvalidAdapter.selector);
        r.setAdapter(wrongUsdc);

        vm.expectEmit(address(r));
        emit BurnRouter.AdapterSet(address(adapter));
        r.setAdapter(adapter);
        vm.expectRevert(BurnRouter.AlreadySet.selector);
        r.setAdapter(adapter);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- buyAndBurn

    function test_buyAndBurn_burnsViaBurnFunction() public {
        uint256 supplyBefore = zelt.totalSupply();
        uint256 spot = adapter.spotOut(100e6);
        vm.prank(keeper);
        uint256 burned = router.buyAndBurn(100e6, 0);
        assertGt(burned, spot * 98 / 100);
        assertLt(burned, spot);
        assertEq(zelt.totalSupply(), supplyBefore - burned);
        assertEq(zelt.balanceOf(address(router)), 0);
        assertEq(usdc.balanceOf(address(router)), 900e6);
        assertEq(usdc.allowance(address(router), address(adapter)), 0);
    }

    function test_buyAndBurn_emits() public {
        // amount depends on pool math; check the event's emitter, signature and the deterministic fields
        uint256 snap = vm.snapshotState();
        vm.prank(keeper);
        uint256 burned = router.buyAndBurn(100e6, 0);
        vm.revertToState(snap);
        vm.expectEmit(address(router));
        emit BurnRouter.BoughtAndBurned(100e6, burned, true);
        vm.prank(keeper);
        router.buyAndBurn(100e6, 0);
    }

    function test_buyAndBurn_sendsToDeadWithoutBurnFunction() public {
        MockToken plain = new MockToken("Plain", "PZ");
        (BurnRouter r,) = _routerFor(address(plain));
        vm.prank(keeper);
        uint256 burned = r.buyAndBurn(100e6, 0);
        assertEq(plain.balanceOf(DEAD), burned);
        assertEq(plain.balanceOf(address(r)), 0);
    }

    function test_buyAndBurn_silentBurnFallsBackToDead() public {
        MockSilentToken silent = new MockSilentToken();
        (BurnRouter r,) = _routerFor(address(silent));
        vm.prank(keeper);
        uint256 burned = r.buyAndBurn(100e6, 0);
        assertEq(silent.balanceOf(DEAD), burned);
        assertEq(silent.balanceOf(address(r)), 0);
    }

    function _routerFor(address token) internal returns (BurnRouter r, UniswapV2Adapter a) {
        MockUniswapV2Pair p = _pool(token, 100_000e6, 10_000_000e18);
        a = new UniswapV2Adapter(IUniswapV2Pair(address(p)), address(usdc), token, 30);
        r = new BurnRouter(IERC20(address(usdc)), admin, keeper);
        vm.startPrank(admin);
        r.setZelt(IERC20(token));
        r.setAdapter(a);
        vm.stopPrank();
        usdc.mint(address(r), 1_000e6);
    }

    function test_buyAndBurn_rejectsMoreThan2PercentImpact() public {
        // 100,000 USDC pool: 2,000 USDC in is ~2% impact plus the 0.3% fee -> over the cap
        usdc.mint(address(router), 2_000e6);
        vm.prank(keeper);
        vm.expectRevert(); // adapter's InsufficientOutput (min = 98% of spot)
        router.buyAndBurn(2_000e6, 0);
        // 1,000 USDC (~1% + 0.3% fee) passes
        vm.prank(keeper);
        router.buyAndBurn(1_000e6, 0);
    }

    function test_buyAndBurn_keeperMinOutIsRespected() public {
        uint256 spot = adapter.spotOut(100e6);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(UniswapV2Adapter.InsufficientOutput.selector));
        router.buyAndBurn(100e6, spot); // the LP fee alone makes `spot` unreachable
    }

    function test_buyAndBurn_checksWhatActuallyArrived() public {
        MockToken t = new MockToken("T", "T");
        // claims spot = 1,000 ZELT but delivers 97% of it (and reports the full amount)
        MisbehavingAdapter bad = new MisbehavingAdapter(address(usdc), address(t), 9_700, 1_000e18);
        BurnRouter r = new BurnRouter(IERC20(address(usdc)), admin, keeper);
        vm.startPrank(admin);
        r.setZelt(IERC20(address(t)));
        r.setAdapter(IZeltSwapAdapter(address(bad)));
        vm.stopPrank();
        usdc.mint(address(r), 100e6);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(BurnRouter.PriceImpactTooHigh.selector, 970e18, 980e18));
        r.buyAndBurn(100e6, 0);
    }

    function test_buyAndBurn_noLiquidity() public {
        MockToken t = new MockToken("T", "T");
        MisbehavingAdapter empty = new MisbehavingAdapter(address(usdc), address(t), 10_000, 0);
        BurnRouter r = new BurnRouter(IERC20(address(usdc)), admin, keeper);
        vm.startPrank(admin);
        r.setZelt(IERC20(address(t)));
        r.setAdapter(IZeltSwapAdapter(address(empty)));
        vm.stopPrank();
        usdc.mint(address(r), 100e6);
        vm.prank(keeper);
        vm.expectRevert(BurnRouter.NoLiquidity.selector);
        r.buyAndBurn(100e6, 0);
    }

    function test_buyAndBurn_onlyKeeper() public {
        bytes32 role = router.KEEPER_ROLE();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role));
        router.buyAndBurn(1e6, 0);
    }

    function test_buyAndBurn_amountChecks() public {
        vm.startPrank(keeper);
        vm.expectRevert(BurnRouter.InvalidAmount.selector);
        router.buyAndBurn(0, 0);
        vm.expectRevert(BurnRouter.InvalidAmount.selector);
        router.buyAndBurn(1_000e6 + 1, 0);
        vm.stopPrank();
    }

    function test_buyAndBurn_beforeAdapterSetUsdcJustAccumulates() public {
        BurnRouter r = new BurnRouter(IERC20(address(usdc)), admin, keeper);
        usdc.mint(address(r), 10e6);
        vm.prank(keeper);
        vm.expectRevert(BurnRouter.AdapterNotSet.selector);
        r.buyAndBurn(10e6, 0);
        assertEq(usdc.balanceOf(address(r)), 10e6);
    }

    function test_buyAndBurn_ignoresPreexistingZelt() public {
        zelt.mint(address(router), 5e18); // e.g. someone sent ZELT here
        vm.prank(keeper);
        uint256 burned = router.buyAndBurn(100e6, 0);
        assertEq(zelt.balanceOf(address(router)), 5e18);
        assertGt(burned, 0);
    }
}

contract UniswapV2AdapterTest is Test {
    MockUSDC internal usdc;
    MockToken internal zelt;

    function setUp() public {
        usdc = new MockUSDC();
        zelt = new MockToken("ZELT", "ZELT");
    }

    function _pool(uint256 u, uint256 z) internal returns (MockUniswapV2Pair p) {
        p = new MockUniswapV2Pair(address(usdc), address(zelt));
        usdc.mint(address(p), u);
        zelt.mint(address(p), z);
        p.sync();
    }

    function test_constructor_validation() public {
        MockUniswapV2Pair p = _pool(1e6, 1e18);
        IUniswapV2Pair ip = IUniswapV2Pair(address(p));
        vm.expectRevert(UniswapV2Adapter.InvalidPair.selector);
        new UniswapV2Adapter(IUniswapV2Pair(address(0)), address(usdc), address(zelt), 30);
        vm.expectRevert(UniswapV2Adapter.InvalidPair.selector);
        new UniswapV2Adapter(ip, address(usdc), address(usdc), 30);
        address x = makeAddr("x");
        address y = makeAddr("y");
        vm.expectRevert(UniswapV2Adapter.InvalidPair.selector);
        new UniswapV2Adapter(ip, x, address(zelt), 30);
        vm.expectRevert(UniswapV2Adapter.InvalidPair.selector);
        new UniswapV2Adapter(ip, address(usdc), y, 30);
        vm.expectRevert(UniswapV2Adapter.InvalidFee.selector);
        new UniswapV2Adapter(ip, address(usdc), address(zelt), 1_001);

        // Same checks through a non-view call: forge coverage drops hits from reverting creations and staticcalls.
        AdapterHarness h = new AdapterHarness(ip, address(usdc), address(zelt));
        vm.expectRevert(UniswapV2Adapter.InvalidPair.selector);
        h.check(ip, x, address(zelt), 30);
        vm.expectRevert(UniswapV2Adapter.InvalidPair.selector);
        h.check(ip, address(usdc), y, 30);
        vm.expectRevert(UniswapV2Adapter.InvalidFee.selector);
        h.check(ip, address(usdc), address(zelt), 1_001);
        assertEq(h.check(ip, address(usdc), address(zelt), 30), address(usdc) < address(zelt));
        assertEq(h.validate(ip, address(usdc), address(zelt), 30), address(usdc) < address(zelt));
    }

    function test_spotOut_emptyPoolIsZero() public {
        MockUniswapV2Pair p = new MockUniswapV2Pair(address(usdc), address(zelt));
        UniswapV2Adapter a = new UniswapV2Adapter(IUniswapV2Pair(address(p)), address(usdc), address(zelt), 30);
        assertEq(a.spotOut(1e6), 0);
        assertEq(a.usdc(), address(usdc));
        assertEq(a.zelt(), address(zelt));
    }

    /// Deploys ZELT tokens until one sorts on the requested side of USDC.
    function _zeltSorted(bool beforeUsdc) internal returns (MockToken t) {
        do {
            t = new MockToken("ZELT", "ZELT");
        } while ((address(t) < address(usdc)) != beforeUsdc);
    }

    function test_swap_bothTokenOrders() public {
        for (uint256 i = 0; i < 2; i++) {
            zelt = _zeltSorted(i == 0); // ZELT as token0, then as token1
            MockUniswapV2Pair p = _pool(100_000e6, 10_000_000e18);
            UniswapV2Adapter a = new UniswapV2Adapter(IUniswapV2Pair(address(p)), address(usdc), address(zelt), 30);
            uint256 spot = a.spotOut(10e6);
            usdc.mint(address(this), 10e6);
            usdc.approve(address(a), 10e6);
            uint256 out = a.swap(10e6, 0, address(this));
            assertEq(zelt.balanceOf(address(this)), out);
            assertGt(out, spot * 99 / 100); // 0.3% fee + 0.01% impact
            assertLt(out, spot);
        }
    }

    function test_swap_insufficientOutput() public {
        MockUniswapV2Pair p = _pool(100_000e6, 10_000_000e18);
        UniswapV2Adapter a = new UniswapV2Adapter(IUniswapV2Pair(address(p)), address(usdc), address(zelt), 30);
        usdc.mint(address(this), 10e6);
        usdc.approve(address(a), 10e6);
        uint256 spot = a.spotOut(10e6);
        vm.expectRevert(UniswapV2Adapter.InsufficientOutput.selector);
        a.swap(10e6, spot, address(this));
    }
}

/// @notice Exposes `validate` through a non-view function (coverage harness).
contract AdapterHarness is UniswapV2Adapter {
    constructor(IUniswapV2Pair pair_, address usdc_, address zelt_) UniswapV2Adapter(pair_, usdc_, zelt_, 30) {}

    function check(IUniswapV2Pair pair_, address usdc_, address zelt_, uint256 feeBps_) external returns (bool) {
        emit Checked();
        return validate(pair_, usdc_, zelt_, feeBps_);
    }

    event Checked();
}
