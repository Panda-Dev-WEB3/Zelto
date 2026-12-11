// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BurnRouter} from "../src/BurnRouter.sol";
import {CashbackDistributor} from "../src/CashbackDistributor.sol";
import {FeeSplitter} from "../src/FeeSplitter.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {ZELTStaking} from "../src/ZELTStaking.sol";
import {AutoReloadPolicy} from "../src/autoreload/AutoReloadPolicy.sol";
import {IModule, PackedUserOperation} from "../src/autoreload/IKernelModules.sol";
import {SessionKeySigner} from "../src/autoreload/SessionKeySigner.sol";
import {IZeltSwapAdapter} from "../src/interfaces/IZeltSwapAdapter.sol";
import {IUniswapV2Pair, UniswapV2Adapter} from "../src/UniswapV2Adapter.sol";
import {MockUniswapV2Pair} from "./mocks/MockSwap.sol";
import {MockBurnableToken, MockToken} from "./mocks/MockTokens.sol";
import {Merkle4} from "./utils/Merkle4.sol";

/// @notice The adapter an attacker holding the admin role would install: a tiny spot price, keeps the USDC.
contract StealingAdapter is IZeltSwapAdapter {
    address public immutable usdc;
    address public immutable zelt;
    address internal immutable thief;

    constructor(address usdc_, address zelt_, address thief_) {
        usdc = usdc_;
        zelt = zelt_;
        thief = thief_;
    }

    function spotOut(uint256) external pure returns (uint256) {
        return 1;
    }

    function swap(uint256 usdcIn, uint256, address) external returns (uint256) {
        IERC20(usdc).transferFrom(msg.sender, thief, usdcIn);
        return 0;
    }
}

/// @notice A stand-in for a Kernel account: it holds USDC, has approved the escrow, hosts the auto-reload modules
/// (they see it as msg.sender) and executes a UserOp's single call only if the real policy validates it first, within
/// the validity window the policy returns. It is the same gate Kernel applies; only the EntryPoint is missing.
contract ToyKernel {
    error PolicyRejected();
    error OutsideWindow();

    bytes4 internal constant EXECUTE = bytes4(keccak256("execute(bytes32,bytes)"));

    constructor(IERC20 usdc, address escrow) {
        usdc.approve(escrow, type(uint256).max);
    }

    function install(address module, bytes calldata data) external {
        IModule(module).onInstall(data);
    }

    function run(AutoReloadPolicy policy, bytes32 id, PackedUserOperation calldata op) external {
        uint256 vd = policy.checkUserOpPolicy(id, op);
        if (uint160(vd) != 0) revert PolicyRejected();
        if (block.timestamp < (vd >> 208) || block.timestamp > ((vd >> 160) & type(uint48).max)) {
            revert OutsideWindow();
        }
        (, bytes memory exec) = abi.decode(op.callData[4:], (bytes32, bytes));
        address target = address(bytes20(exec));
        bytes memory data = new bytes(exec.length - 52);
        for (uint256 i; i < data.length; i++) {
            data[i] = exec[52 + i];
        }
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// @notice Spec §9 admin-path test (M9a). An attacker holds every role on every contract while open orders, a stake,
/// a posted cashback epoch and installed auto-reload modules are in place, and calls every privileged function.
/// Afterwards: each open order ended at its account (refund) or at the immutable settlement (fill before the deadline,
/// the only fill path); the stake is withdrawable only by its owner; the posted epoch still pays every leaf; the
/// modules still hold the account's own rules. What the roles reach is protocol money only: the unreserved cashback
/// pool and the burn share (recorded in contracts/admin-paths.json).
/// The escrow admin can execute an inflated config (the worst the bounds allow). That raises the price of future
/// reloads only: a manual `open` reverts above the passkey-signed maxTotal, and an auto-reload (real policy) is bounded
/// by maxPerReload per reload and dailyCap per UTC day, fees included. Two further tests show the cashback veto window
/// and an inflated-but-legal config draining an auto-reload account no further than dailyCap (reached exactly in the
/// worst case). The drained money refunds at the deadline unless filled: a compromised FILLER_ROLE can fill before the
/// deadline and send maxTotal - amount to settlement as cost, still bounded by dailyCap per UTC day.
/// NumberRegistry has no privileged functions.
contract AdminPathsTest is Test {
    MockToken internal usdc;
    MockBurnableToken internal zelt;
    ReloadEscrow internal escrow;
    FeeSplitter internal splitter;
    CashbackDistributor internal distributor;
    ZELTStaking internal staking;
    BurnRouter internal burnRouter;
    AutoReloadPolicy internal policy;
    SessionKeySigner internal signer;
    ToyKernel internal acct;

    address internal admin = makeAddr("admin");
    address internal attacker = makeAddr("attacker");
    address internal settlement = makeAddr("settlement");
    address internal treasury = makeAddr("treasury");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal dave = makeAddr("dave");
    address internal sessionKey = makeAddr("session key");

    bytes32 internal constant CARD = keccak256("card");
    bytes32 internal constant PERMISSION = bytes32(bytes4(0x5a17a710));
    bytes4 internal constant EXECUTE = bytes4(keccak256("execute(bytes32,bytes)"));
    bytes4 internal constant OPEN = bytes4(keccak256("open(bytes32,uint256,uint256,bytes32)"));
    uint256 internal constant START = 1_764_806_400;
    uint256 internal constant MAX_PER_RELOAD = 100e6;
    uint256 internal constant DAILY_CAP = 250e6;

    address[4] internal users;
    uint256[4] internal owed = [uint256(10e6), 20e6, 30e6, 40e6];
    bytes32[4] internal leaves;
    uint256 internal aliceOrder;
    uint256 internal bobOrder;
    uint256 internal bobBefore;
    uint256 internal aliceTotal;
    uint256 internal oldQuote10; // what a user was quoted for a $10 reload before any config change
    uint256 internal refs;

    function setUp() public {
        vm.warp(START);
        usdc = new MockToken("USD Coin", "USDC");
        zelt = new MockBurnableToken();
        distributor = new CashbackDistributor(usdc, admin, admin);
        staking = new ZELTStaking(
            usdc, address(distributor), admin, ZELTStaking.Tiers({tier1: 100e18, tier2: 1_000e18, tier3: 10_000e18})
        );
        burnRouter = new BurnRouter(usdc, admin, admin);
        splitter = new FeeSplitter(usdc, address(distributor), treasury, address(staking), address(burnRouter));
        escrow = new ReloadEscrow(
            usdc,
            settlement,
            address(splitter),
            admin,
            ReloadEscrow.Config({
                minReload: 5e6,
                perReload: 500e6,
                perAccountDay: 1_000e6,
                globalDay: 100_000e6,
                timeout: 1 hours,
                feeBps: 150,
                costBps: 310,
                costFlat: 1_770_000
            }),
            1
        );
        policy = new AutoReloadPolicy();
        signer = new SessionKeySigner();
        acct = new ToyKernel(usdc, address(escrow));
        vm.startPrank(admin);
        staking.setZelt(zelt);
        burnRouter.setZelt(zelt);
        vm.stopPrank();

        // a cashback epoch posted and past its 24 h veto window
        users = [alice, bob, carol, dave];
        for (uint256 i; i < 4; i++) {
            leaves[i] = distributor.leaf(1, users[i], owed[i]);
        }
        usdc.mint(address(distributor), 1_000e6);
        vm.prank(admin);
        distributor.post(1, Merkle4.root(leaves), 100e6);
        vm.warp(START + 25 hours);

        // two open orders, each signed with the quoted total as the maximum
        usdc.mint(alice, 1_000e6);
        usdc.mint(bob, 1_000e6);
        (,, oldQuote10) = escrow.quote(10e6);
        (,, aliceTotal) = escrow.quote(100e6);
        vm.startPrank(alice);
        usdc.approve(address(escrow), type(uint256).max);
        aliceOrder = escrow.open(CARD, 100e6, aliceTotal, keccak256("alice-1"));
        vm.stopPrank();
        bobBefore = usdc.balanceOf(bob);
        (,, uint256 bobTotal) = escrow.quote(200e6);
        vm.startPrank(bob);
        usdc.approve(address(escrow), type(uint256).max);
        bobOrder = escrow.open(CARD, 200e6, bobTotal, keccak256("bob-1"));
        vm.stopPrank();

        // a locked stake
        zelt.mint(alice, 1_000e18);
        vm.startPrank(alice);
        zelt.approve(address(staking), type(uint256).max);
        staking.stake(1_000e18, uint64(block.timestamp + 31 days));
        vm.stopPrank();

        // an auto-reload account: modules installed by the account itself, funded, session key held by the keeper
        usdc.mint(address(acct), 1_000e6);
        acct.install(
            address(policy),
            abi.encodePacked(
                PERMISSION,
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
        acct.install(address(signer), abi.encodePacked(PERMISSION, sessionKey));

        // the burn share waiting in the router
        usdc.mint(address(burnRouter), 50e6);

        // the attacker holds every role
        vm.startPrank(admin);
        escrow.grantRole(escrow.DEFAULT_ADMIN_ROLE(), attacker);
        escrow.grantRole(escrow.FILLER_ROLE(), attacker);
        escrow.grantRole(escrow.PAUSER_ROLE(), attacker);
        distributor.grantRole(distributor.DEFAULT_ADMIN_ROLE(), attacker);
        distributor.grantRole(distributor.PUBLISHER_ROLE(), attacker);
        staking.grantRole(staking.DEFAULT_ADMIN_ROLE(), attacker);
        burnRouter.grantRole(burnRouter.DEFAULT_ADMIN_ROLE(), attacker);
        burnRouter.grantRole(burnRouter.KEEPER_ROLE(), attacker);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- helpers

    function _inflated(uint128 costFlat) internal pure returns (ReloadEscrow.Config memory) {
        return ReloadEscrow.Config({
            minReload: 1,
            perReload: 1_000_000e6,
            perAccountDay: 1_000_000e6,
            globalDay: 1_000_000e6,
            timeout: 1 days,
            feeBps: 1_000,
            costBps: 1_000,
            costFlat: costFlat
        });
    }

    /// The keeper's UserOp for one auto-reload `open`, with the day declared in the signature slot.
    function _autoOp(uint256 amount, uint256 maxTotal) internal returns (PackedUserOperation memory op) {
        op.sender = address(acct);
        op.callData = abi.encodeWithSelector(
            EXECUTE,
            bytes32(0),
            abi.encodePacked(
                address(escrow), uint256(0), abi.encodeWithSelector(OPEN, CARD, amount, maxTotal, bytes32(++refs))
            )
        );
        op.signature = abi.encode(block.timestamp / 1 days);
    }

    function _balances() internal view returns (uint256 sum) {
        for (uint256 i; i < 4; i++) {
            sum += usdc.balanceOf(users[i]);
        }
        sum += usdc.balanceOf(address(acct));
    }

    function test_attackerWithEveryRoleCannotTakeWhatUsersAreOwed() public {
        ReloadEscrow.Order memory a = escrow.orders(aliceOrder);
        usdc.mint(carol, 1_000e6);
        vm.prank(carol);
        usdc.approve(address(escrow), type(uint256).max);

        vm.startPrank(attacker);
        // escrow: pause, fill one order (to the immutable settlement), queue the worst config the bounds allow
        escrow.pause();
        escrow.fill(aliceOrder, keccak256("attacker ref"));
        escrow.proposeConfig(_inflated(100e6));
        escrow.cancelConfig();
        vm.expectRevert(ReloadEscrow.NoPendingConfig.selector);
        escrow.cancelConfig();
        escrow.proposeConfig(_inflated(100e6));
        vm.expectRevert(
            abi.encodeWithSelector(ReloadEscrow.ConfigDelayNotElapsed.selector, uint64(block.timestamp + 48 hours))
        );
        escrow.executeConfig();
        escrow.unpause();
        // cashback: the posted epoch is past its veto window; a new epoch can only use the unreserved pool
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotVetoable.selector, 1));
        distributor.veto(1);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotExpirable.selector, 1));
        distributor.expire(1);
        uint256 pool = distributor.available();
        distributor.post(2, distributor.leaf(2, attacker, pool), pool);
        // staking and burn router: tokens are set once; tiers only behind the delay (and cancellable)
        vm.expectRevert(ZELTStaking.ZeltAlreadySet.selector);
        staking.setZelt(IERC20(address(usdc)));
        staking.proposeTiers(ZELTStaking.Tiers({tier1: 1, tier2: 1, tier3: 1}));
        staking.cancelTiers();
        vm.expectRevert(ZELTStaking.NoPendingTiers.selector);
        staking.cancelTiers();
        staking.proposeTiers(ZELTStaking.Tiers({tier1: 1, tier2: 1, tier3: 1}));
        vm.expectRevert(
            abi.encodeWithSelector(ZELTStaking.TiersDelayNotElapsed.selector, uint64(block.timestamp + 48 hours))
        );
        staking.executeTiers();
        vm.expectRevert(BurnRouter.AlreadySet.selector);
        burnRouter.setZelt(IERC20(address(usdc)));
        burnRouter.setAdapter(new StealingAdapter(address(usdc), address(zelt), attacker));
        burnRouter.buyAndBurn(50e6, 0); // the burn share: protocol money
        // modules keep state per account: the attacker cannot remove the account's rules or session key, and
        // installing its own under its own address changes nothing of the account's
        vm.expectRevert(abi.encodeWithSelector(IModule.NotInitialized.selector, attacker));
        policy.onUninstall(abi.encodePacked(PERMISSION));
        vm.expectRevert(abi.encodeWithSelector(IModule.NotInitialized.selector, attacker));
        signer.onUninstall(abi.encodePacked(PERMISSION));
        policy.onInstall(
            abi.encodePacked(
                PERMISSION,
                abi.encode(
                    attacker, CARD, uint128(1), uint128(2), uint128(1e6), uint128(1e6), uint48(block.timestamp + 1 days)
                )
            )
        );
        signer.onInstall(abi.encodePacked(PERMISSION, attacker));
        PackedUserOperation memory forged = _autoOp(1e6, 1e6);
        vm.stopPrank();
        // validation hooks run as the attacker (not an account): no rules, no key, so they refuse
        vm.prank(attacker);
        assertEq(policy.checkUserOpPolicy(bytes32(uint256(1)), forged), 1);
        vm.prank(attacker);
        assertEq(signer.checkUserOpSignature(bytes32(uint256(1)), forged, keccak256("hash")), 1);
        vm.startPrank(attacker);
        // stakes: only their owner can withdraw
        vm.expectRevert(ZELTStaking.InsufficientStake.selector);
        staking.withdraw(1);
        vm.stopPrank();
        assertEq(policy.rules(PERMISSION, address(acct)).escrow, address(escrow));
        assertEq(policy.rules(PERMISSION, address(acct)).dailyCap, DAILY_CAP);
        assertEq(signer.keys(PERMISSION, address(acct)), sessionKey);

        // the filled order went to the immutable settlement, its fee to the immutable fee recipient
        assertEq(uint8(escrow.orders(aliceOrder).status), uint8(ReloadEscrow.Status.Filled));
        assertEq(usdc.balanceOf(settlement), uint256(a.amount) + a.cost);
        assertEq(usdc.balanceOf(address(splitter)), a.fee);
        assertEq(escrow.settlement(), settlement);
        assertEq(usdc.balanceOf(alice), 1_000e6 - aliceTotal); // alice paid her signed total, nothing more

        // after the deadline (and the config delay) a late fill is refused and the open order refunds in full
        vm.warp(block.timestamp + 48 hours);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.DeadlinePassed.selector, bobOrder));
        escrow.fill(bobOrder, keccak256("too late"));
        escrow.executeConfig(); // the inflated config is now live: costFlat $100, 10% + 10%
        staking.executeTiers();

        // manual path: a $10 reload quoted before the change reverts above the quote the user signed
        (,, uint256 newTotal) = escrow.quote(10e6);
        assertEq(newTotal, 10e6 + 100e6 + 1e6 + 1e6);
        uint256 carolBefore = usdc.balanceOf(carol);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.TotalAboveMax.selector, newTotal, oldQuote10));
        escrow.open(CARD, 10e6, oldQuote10, keccak256("carol-1"));
        assertEq(usdc.balanceOf(carol), carolBefore);

        // auto path through the real policy: every reload the session key can sign is refused or reverts
        uint256 acctBefore = usdc.balanceOf(address(acct));
        PackedUserOperation memory tiny = _autoOp(1, MAX_PER_RELOAD); // $0.000001 reload, signed max $100
        vm.expectRevert(abi.encodeWithSelector(ReloadEscrow.TotalAboveMax.selector, 1 + 100e6 + 1 + 1, MAX_PER_RELOAD));
        acct.run(policy, PERMISSION, tiny);
        PackedUserOperation memory big = _autoOp(1e6, MAX_PER_RELOAD + 1); // above maxPerReload
        vm.expectRevert(ToyKernel.PolicyRejected.selector);
        acct.run(policy, PERMISSION, big);
        assertEq(usdc.balanceOf(address(acct)), acctBefore);
        assertLe(acctBefore - usdc.balanceOf(address(acct)), DAILY_CAP);

        escrow.refund(bobOrder);
        assertEq(usdc.balanceOf(bob), bobBefore);
        assertEq(usdc.balanceOf(address(escrow)), 0);
        assertEq(escrow.openTotal(), 0);

        // the attacker's epoch only had the unreserved pool; epoch 1 still pays every leaf
        distributor.claim(2, attacker, pool, new bytes32[](0));
        for (uint256 i; i < 4; i++) {
            uint256 b = usdc.balanceOf(users[i]);
            distributor.claim(1, users[i], owed[i], Merkle4.proof(leaves, i));
            assertEq(usdc.balanceOf(users[i]), b + owed[i]);
        }
        assertEq(usdc.balanceOf(attacker), pool + 50e6); // protocol money only: pool + burn share
        assertEq(usdc.balanceOf(alice), 1_000e6 - aliceTotal + owed[0]);

        // the permissionless money movers only ever pay the immutable recipients (protocol funds)
        uint256 userMoney = _balances();
        uint256 fee = usdc.balanceOf(address(splitter));
        assertEq(splitter.distribute(), fee);
        vm.expectRevert(FeeSplitter.NothingToDistribute.selector);
        splitter.distribute();
        staking.forwardPerkFunds(); // 5% perk share to the immutable cashback distributor
        vm.expectRevert(ZELTStaking.NothingToForward.selector);
        staking.forwardPerkFunds();
        assertEq(usdc.balanceOf(address(splitter)), 0);
        assertEq(usdc.balanceOf(address(staking)), 0);
        assertEq(_balances(), userMoney);

        // role management: the attacker can only hand out or drop roles, never move money
        vm.startPrank(attacker);
        bytes32 adminRole = escrow.DEFAULT_ADMIN_ROLE();
        escrow.grantRole(escrow.FILLER_ROLE(), makeAddr("accomplice"));
        escrow.revokeRole(escrow.FILLER_ROLE(), attacker);
        bytes32 pauser = escrow.PAUSER_ROLE();
        vm.expectRevert(abi.encodeWithSignature("AccessControlBadConfirmation()"));
        escrow.renounceRole(pauser, alice);
        escrow.renounceRole(pauser, attacker);
        distributor.grantRole(distributor.PUBLISHER_ROLE(), makeAddr("accomplice"));
        distributor.revokeRole(distributor.PUBLISHER_ROLE(), attacker);
        distributor.renounceRole(adminRole, attacker);
        staking.grantRole(adminRole, makeAddr("accomplice"));
        staking.revokeRole(adminRole, makeAddr("accomplice"));
        staking.renounceRole(adminRole, attacker);
        burnRouter.revokeRole(burnRouter.KEEPER_ROLE(), attacker);
        burnRouter.renounceRole(adminRole, attacker);
        vm.stopPrank();
        assertEq(_balances(), userMoney);

        // alice's modules are intact; her stake is hers once unlocked
        assertEq(policy.rules(PERMISSION, address(acct)).cardRef, CARD);
        assertTrue(signer.isInitialized(address(acct)));
        vm.warp(START + 25 hours + 48 hours + 31 days);
        vm.expectRevert(ZELTStaking.InsufficientStake.selector);
        vm.prank(attacker);
        staking.withdraw(1_000e18);
        vm.prank(alice);
        staking.withdraw(1_000e18);
        assertEq(zelt.balanceOf(alice), 1_000e18);
    }

    /// Inside the 24 h window a publisher who is also admin can veto a pending epoch and re-post its id with a root
    /// that pays itself: that takes the unreserved pool and the pending epoch's money. Epochs past their window
    /// (epoch 1 here) are not touched: every leaf stays payable.
    function test_compromisedPublisherAndAdminTakeOnlyPoolAndPendingEpoch() public {
        // an honest epoch 2 inside its window, paying alice and bob 150 USDC
        bytes32[4] memory l2;
        l2[0] = distributor.leaf(2, alice, 100e6);
        l2[1] = distributor.leaf(2, bob, 50e6);
        l2[2] = distributor.leaf(2, carol, 0);
        l2[3] = distributor.leaf(2, dave, 0);
        vm.prank(admin);
        distributor.post(2, Merkle4.root(l2), 150e6);
        assertEq(distributor.available(), 1_000e6 - 100e6 - 150e6);

        vm.startPrank(attacker);
        distributor.veto(2); // inside the window
        uint256 grab = distributor.available(); // unreserved pool + the vetoed epoch's reservation
        assertEq(grab, 1_000e6 - 100e6);
        distributor.post(2, distributor.leaf(2, attacker, grab), grab); // a Vetoed epoch id can be posted again
        vm.stopPrank();

        vm.warp(block.timestamp + 24 hours);
        distributor.claim(2, attacker, grab, new bytes32[](0));
        assertEq(usdc.balanceOf(attacker), grab);
        // the pending epoch's users lose out (that is what the independent veto window guards)...
        vm.expectRevert(CashbackDistributor.InvalidProof.selector);
        distributor.claim(2, alice, 100e6, Merkle4.proof(l2, 0));
        // ...but every amount owed by an epoch past its window is still payable in full
        for (uint256 i; i < 4; i++) {
            uint256 b = usdc.balanceOf(users[i]);
            distributor.claim(1, users[i], owed[i], Merkle4.proof(leaves, i));
            assertEq(usdc.balanceOf(users[i]), b + owed[i]);
        }
        assertEq(usdc.balanceOf(address(distributor)), 0);
    }

    /// A config at the edge of what the policy tolerates (cost $40 flat + 10%, fee 10%): the session key reloads
    /// with every total landing exactly on its signed maxTotal (100 + 100 + 50), so the day's loss equals dailyCap
    /// exactly, never more, and the next reload is refused. The money goes into the escrow for the account's own card.
    /// It comes back at the deadline only while unfilled: a compromised FILLER_ROLE can fill an order before the
    /// deadline and send maxTotal - amount to settlement as cost, still bounded by dailyCap per day.
    function test_inflatedConfigDrainsAnAutoReloadAccountNoFurtherThanDailyCap() public {
        vm.prank(attacker);
        escrow.proposeConfig(_inflated(40e6));
        vm.warp(block.timestamp + 48 hours);
        escrow.executeConfig();
        uint256 before = usdc.balanceOf(address(acct));

        // amount + 10% cost + $40 + 10% fee == maxTotal, to the unit (the last: 8_333_332 + 2 * 833_334 + 40e6)
        uint256[3] memory amounts = [uint256(50e6), 50e6, 8_333_332];
        uint256[3] memory maxTotals = [MAX_PER_RELOAD, MAX_PER_RELOAD, 50e6];
        uint256 sum;
        for (uint256 i; i < 3; i++) {
            (,, uint256 total) = escrow.quote(amounts[i]);
            assertEq(total, maxTotals[i]);
            sum += total;
            acct.run(policy, PERMISSION, _autoOp(amounts[i], maxTotals[i]));
        }
        assertEq(sum, DAILY_CAP);
        assertEq(before - usdc.balanceOf(address(acct)), DAILY_CAP); // the worst case: exactly dailyCap, no more
        assertEq(usdc.balanceOf(address(escrow)), escrow.openTotal()); // escrowed, not taken

        // the next reload, however small, is refused for the rest of the UTC day
        PackedUserOperation memory more = _autoOp(1e6, MAX_PER_RELOAD);
        vm.expectRevert(ToyKernel.PolicyRejected.selector);
        acct.run(policy, PERMISSION, more);
        assertEq(before - usdc.balanceOf(address(acct)), DAILY_CAP);

        // unfilled, the orders refund to the account at the deadline
        vm.warp(block.timestamp + 1 days);
        uint256 last = escrow.nextId();
        escrow.refund(last - 1);
        escrow.refund(last - 2);
        escrow.refund(last - 3);
        assertEq(usdc.balanceOf(address(acct)), before);
    }

    function test_uniswapAdapterOnlyMovesTheCallersUsdc() public {
        MockUniswapV2Pair pair = new MockUniswapV2Pair(address(usdc), address(zelt));
        usdc.mint(address(pair), 100_000e6);
        zelt.mint(address(pair), 10_000_000e18);
        pair.sync();
        UniswapV2Adapter adapter = new UniswapV2Adapter(IUniswapV2Pair(address(pair)), address(usdc), address(zelt), 30);
        // alice has approved the escrow only: the adapter cannot reach her USDC, whoever calls it
        uint256 aliceBefore = usdc.balanceOf(alice);
        vm.prank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(adapter), 0, 10e6)
        );
        adapter.swap(10e6, 0, attacker); // the attacker has no USDC and no allowance
        usdc.mint(attacker, 10e6);
        vm.startPrank(attacker);
        usdc.approve(address(adapter), 10e6);
        adapter.swap(10e6, 0, attacker);
        vm.stopPrank();
        assertEq(usdc.balanceOf(attacker), 0);
        assertGt(zelt.balanceOf(attacker), 0);
        assertEq(usdc.balanceOf(alice), aliceBefore);
    }
}
