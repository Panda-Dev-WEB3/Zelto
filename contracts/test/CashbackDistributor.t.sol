// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {CashbackDistributor} from "../src/CashbackDistributor.sol";
import {MockUSDC} from "../src/test-tokens/MockUSDC.sol";
import {Merkle4} from "./utils/Merkle4.sol";

contract CashbackDistributorTest is Test {
    MockUSDC internal usdc;
    CashbackDistributor internal dist;
    address internal admin = makeAddr("admin");
    address internal publisher = makeAddr("publisher");
    address internal stranger = makeAddr("stranger");
    address[4] internal accounts;
    uint256[4] internal amounts = [uint256(10e6), 20e6, 30e6, 40e6]; // total 100e6

    uint256 internal constant EPOCH = 2_920; // a week number

    function setUp() public {
        vm.warp(1_764_806_400);
        usdc = new MockUSDC();
        dist = new CashbackDistributor(IERC20(address(usdc)), admin, publisher);
        for (uint256 i = 0; i < 4; i++) {
            accounts[i] = makeAddr(string(abi.encodePacked("acct", vm.toString(i))));
        }
        usdc.mint(address(dist), 1_000e6);
    }

    function _leaves(uint256 epoch) internal view returns (bytes32[4] memory l) {
        for (uint256 i = 0; i < 4; i++) {
            l[i] = dist.leaf(epoch, accounts[i], amounts[i]);
        }
    }

    function _post(uint256 epoch) internal returns (bytes32[4] memory l) {
        l = _leaves(epoch);
        vm.prank(publisher);
        dist.post(epoch, Merkle4.root(l), 100e6);
    }

    function _claim(uint256 epoch, bytes32[4] memory l, uint256 i) internal {
        dist.claim(epoch, accounts[i], amounts[i], Merkle4.proof(l, i));
    }

    // ---------------------------------------------------------------- constructor

    function test_constructor() public view {
        assertEq(address(dist.usdc()), address(usdc));
        assertTrue(dist.hasRole(dist.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(dist.hasRole(dist.PUBLISHER_ROLE(), publisher));
    }

    function test_constructor_revertsOnZero() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(CashbackDistributor.ZeroAddress.selector);
        new CashbackDistributor(IERC20(address(0)), admin, publisher);
        vm.expectRevert(CashbackDistributor.ZeroAddress.selector);
        new CashbackDistributor(u, address(0), publisher);
        vm.expectRevert(CashbackDistributor.ZeroAddress.selector);
        new CashbackDistributor(u, admin, address(0));
    }

    // ---------------------------------------------------------------- post

    function test_post_reservesAndOpensWindow() public {
        bytes32[4] memory l = _leaves(EPOCH);
        bytes32 root = Merkle4.root(l);
        uint64 claimableAt = uint64(block.timestamp + 24 hours);
        vm.expectEmit(address(dist));
        emit CashbackDistributor.EpochPosted(EPOCH, root, 100e6, claimableAt);
        vm.prank(publisher);
        dist.post(EPOCH, root, 100e6);

        CashbackDistributor.Epoch memory e = dist.epochs(EPOCH);
        assertEq(e.root, root);
        assertEq(e.total, 100e6);
        assertEq(e.claimableAt, claimableAt);
        assertEq(uint8(e.status), uint8(CashbackDistributor.Status.Posted));
        assertEq(dist.reserved(), 100e6);
        assertEq(dist.available(), 900e6);
        assertEq(dist.lastEpoch(), EPOCH);
    }

    function test_post_onlyPublisher() public {
        bytes32 role = dist.PUBLISHER_ROLE();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role));
        dist.post(EPOCH, bytes32(uint256(1)), 1);
    }

    function test_post_revertsOnZeroRootOrTotal() public {
        vm.startPrank(publisher);
        vm.expectRevert(CashbackDistributor.InvalidRoot.selector);
        dist.post(EPOCH, bytes32(0), 1);
        vm.expectRevert(CashbackDistributor.InvalidRoot.selector);
        dist.post(EPOCH, bytes32(uint256(1)), 0);
        vm.stopPrank();
    }

    function test_post_epochsMustIncrease() public {
        _post(EPOCH);
        vm.startPrank(publisher);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.EpochNotIncreasing.selector, EPOCH - 1, EPOCH));
        dist.post(EPOCH - 1, bytes32(uint256(1)), 1);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.EpochNotOpen.selector, EPOCH));
        dist.post(EPOCH, bytes32(uint256(1)), 1);
        vm.stopPrank();
    }

    function test_post_epochZeroRejected() public {
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.EpochNotIncreasing.selector, 0, 0));
        dist.post(0, bytes32(uint256(1)), 1);
    }

    function test_post_cannotOverdrawPool() public {
        vm.startPrank(publisher);
        dist.post(EPOCH, bytes32(uint256(1)), 900e6);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.InsufficientPool.selector, 100e6 + 1, 100e6));
        dist.post(EPOCH + 1, bytes32(uint256(1)), 100e6 + 1);
        dist.post(EPOCH + 1, bytes32(uint256(1)), 100e6); // exactly the rest
        vm.stopPrank();
        assertEq(dist.available(), 0);
    }

    // ---------------------------------------------------------------- veto

    function test_veto_releasesAndAllowsRepost() public {
        _post(EPOCH);
        vm.expectEmit(address(dist));
        emit CashbackDistributor.EpochVetoed(EPOCH);
        vm.prank(admin);
        dist.veto(EPOCH);
        assertEq(dist.reserved(), 0);
        assertEq(uint8(dist.epochs(EPOCH).status), uint8(CashbackDistributor.Status.Vetoed));

        // a vetoed root can never be claimed
        vm.warp(block.timestamp + 24 hours);
        bytes32[4] memory l = _leaves(EPOCH);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotClaimable.selector, EPOCH));
        _claim(EPOCH, l, 0);

        // the publisher may post a corrected root for the same epoch, with a fresh window
        _post(EPOCH);
        assertEq(dist.epochs(EPOCH).claimableAt, block.timestamp + 24 hours);
        assertEq(dist.reserved(), 100e6);
    }

    function test_veto_onlyAdmin() public {
        _post(EPOCH);
        bytes32 role = dist.DEFAULT_ADMIN_ROLE();
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, publisher, role));
        dist.veto(EPOCH);
    }

    function test_veto_onlyDuringWindow() public {
        _post(EPOCH);
        vm.warp(block.timestamp + 24 hours);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotVetoable.selector, EPOCH));
        dist.veto(EPOCH);
    }

    function test_veto_revertsOnUnposted() public {
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotVetoable.selector, EPOCH));
        dist.veto(EPOCH);
    }

    // ---------------------------------------------------------------- claim

    function test_claim_paysAccountAfterWindow() public {
        bytes32[4] memory l = _post(EPOCH);
        vm.warp(block.timestamp + 24 hours);
        vm.expectEmit(address(dist));
        emit CashbackDistributor.Claimed(EPOCH, accounts[2], 30e6);
        vm.prank(stranger); // anyone can submit; the money goes to the account
        _claim(EPOCH, l, 2);
        assertEq(usdc.balanceOf(accounts[2]), 30e6);
        assertEq(usdc.balanceOf(stranger), 0);
        assertTrue(dist.hasClaimed(EPOCH, accounts[2]));
        assertEq(dist.reserved(), 70e6);
        assertEq(dist.epochs(EPOCH).claimed, 30e6);
    }

    function test_claim_allFour() public {
        bytes32[4] memory l = _post(EPOCH);
        vm.warp(block.timestamp + 24 hours);
        for (uint256 i = 0; i < 4; i++) {
            _claim(EPOCH, l, i);
        }
        assertEq(dist.reserved(), 0);
        assertEq(usdc.balanceOf(address(dist)), 900e6);
    }

    function test_claim_revertsDuringWindow() public {
        bytes32[4] memory l = _post(EPOCH);
        vm.warp(block.timestamp + 24 hours - 1);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotClaimable.selector, EPOCH));
        _claim(EPOCH, l, 0);
    }

    function test_claim_revertsAfterClaimPeriod() public {
        bytes32[4] memory l = _post(EPOCH);
        vm.warp(block.timestamp + 24 hours + 180 days);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotClaimable.selector, EPOCH));
        _claim(EPOCH, l, 0);
    }

    function test_claim_revertsTwice() public {
        bytes32[4] memory l = _post(EPOCH);
        vm.warp(block.timestamp + 24 hours);
        _claim(EPOCH, l, 1);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.AlreadyClaimed.selector, EPOCH, accounts[1]));
        _claim(EPOCH, l, 1);
    }

    function test_claim_revertsOnWrongAmountOrAccount() public {
        bytes32[4] memory l = _post(EPOCH);
        vm.warp(block.timestamp + 24 hours);
        bytes32[] memory p = Merkle4.proof(l, 0);
        vm.expectRevert(CashbackDistributor.InvalidProof.selector);
        dist.claim(EPOCH, accounts[0], amounts[0] + 1, p);
        vm.expectRevert(CashbackDistributor.InvalidProof.selector);
        dist.claim(EPOCH, stranger, amounts[0], p);
    }

    function test_claim_proofFromOtherEpochRejected() public {
        bytes32[4] memory l = _post(EPOCH);
        bytes32 nextRoot = Merkle4.root(_leaves(EPOCH + 1));
        vm.prank(publisher);
        dist.post(EPOCH + 1, nextRoot, 100e6);
        vm.warp(block.timestamp + 24 hours);
        // epoch is inside the leaf, so EPOCH's proof does not verify against EPOCH + 1
        vm.expectRevert(CashbackDistributor.InvalidProof.selector);
        dist.claim(EPOCH + 1, accounts[0], amounts[0], Merkle4.proof(l, 0));
    }

    function test_claim_rootSummingOverTotalIsCapped() public {
        // a faulty root whose leaves sum to 100e6 but posted with total 50e6: claims stop at the posted total
        bytes32[4] memory l = _leaves(EPOCH);
        vm.prank(publisher);
        dist.post(EPOCH, Merkle4.root(l), 50e6);
        vm.warp(block.timestamp + 24 hours);
        _claim(EPOCH, l, 3); // 40e6
        _claim(EPOCH, l, 0); // 10e6 -> exactly 50e6
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.ExceedsEpochTotal.selector, EPOCH));
        _claim(EPOCH, l, 1);
        assertEq(dist.reserved(), 0);
    }

    // ---------------------------------------------------------------- expire

    function test_expire_releasesUnclaimed() public {
        bytes32[4] memory l = _post(EPOCH);
        vm.warp(block.timestamp + 24 hours);
        _claim(EPOCH, l, 3); // 40e6 claimed, 60e6 unclaimed
        vm.warp(block.timestamp + 180 days);
        vm.expectEmit(address(dist));
        emit CashbackDistributor.EpochExpired(EPOCH, 60e6);
        vm.prank(stranger);
        dist.expire(EPOCH);
        assertEq(dist.reserved(), 0);
        assertEq(dist.available(), 960e6);
        assertEq(uint8(dist.epochs(EPOCH).status), uint8(CashbackDistributor.Status.Expired));
        // rolled into the pool: a later epoch can use it
        vm.prank(publisher);
        dist.post(EPOCH + 30, bytes32(uint256(1)), 960e6);
    }

    function test_expire_revertsTooEarly() public {
        _post(EPOCH);
        vm.warp(block.timestamp + 24 hours + 180 days - 1);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotExpirable.selector, EPOCH));
        dist.expire(EPOCH);
    }

    function test_expire_revertsTwiceOrUnposted() public {
        _post(EPOCH);
        vm.warp(block.timestamp + 24 hours + 180 days);
        dist.expire(EPOCH);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotExpirable.selector, EPOCH));
        dist.expire(EPOCH);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.NotExpirable.selector, EPOCH + 1));
        dist.expire(EPOCH + 1);
    }

    function test_expiredEpochCannotBeReposted() public {
        _post(EPOCH);
        vm.warp(block.timestamp + 24 hours + 180 days);
        dist.expire(EPOCH);
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(CashbackDistributor.EpochNotOpen.selector, EPOCH));
        dist.post(EPOCH, bytes32(uint256(1)), 1);
    }

    function test_available_isZeroWhenBalanceBelowReserved() public {
        // Cannot happen through the contract; guards the view against a balance reduced by token-level action.
        _post(EPOCH);
        vm.store(address(usdc), keccak256(abi.encode(address(dist), uint256(0))), bytes32(uint256(50e6)));
        assertEq(usdc.balanceOf(address(dist)), 50e6);
        assertEq(dist.available(), 0);
    }
}
