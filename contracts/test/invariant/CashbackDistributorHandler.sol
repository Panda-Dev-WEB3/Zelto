// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CashbackDistributor} from "../../src/CashbackDistributor.sol";
import {MockUSDC} from "../../src/test-tokens/MockUSDC.sol";
import {Merkle4} from "../utils/Merkle4.sol";

contract CashbackDistributorHandler is Test {
    CashbackDistributor public immutable dist;
    MockUSDC public immutable usdc;
    address public immutable admin;
    address public immutable publisher;

    address[4] public accounts;
    uint256[] public epochIds;
    mapping(uint256 epoch => uint256[4]) internal amountsOf;
    mapping(uint256 epoch => mapping(uint256 i => uint256)) public ghostClaimCount;
    uint256 public ghostPaidOut;
    uint256 public ghostFunded;
    uint256 internal nextEpoch = 1;

    constructor(CashbackDistributor dist_, MockUSDC usdc_, address admin_, address publisher_) {
        dist = dist_;
        usdc = usdc_;
        admin = admin_;
        publisher = publisher_;
        for (uint256 i = 0; i < 4; i++) {
            accounts[i] = makeAddr(string(abi.encodePacked("claimer", vm.toString(i))));
        }
    }

    function epochCount() external view returns (uint256) {
        return epochIds.length;
    }

    function _leaves(uint256 epoch) internal view returns (bytes32[4] memory l) {
        for (uint256 i = 0; i < 4; i++) {
            l[i] = dist.leaf(epoch, accounts[i], amountsOf[epoch][i]);
        }
    }

    function fund(uint256 amount) external {
        amount = bound(amount, 1, 1_000_000e6);
        usdc.mint(address(dist), amount);
        ghostFunded += amount;
    }

    /// Posts a new epoch (or re-posts a vetoed one). `totalCut` may make the posted total smaller than the leaves'
    /// sum (a faulty root), which the contract must still cap.
    function post(uint256 a0, uint256 a1, uint256 a2, uint256 a3, uint256 totalCut, uint256 repostSeed) external {
        uint256 epoch;
        if (repostSeed % 4 == 0 && epochIds.length > 0) {
            epoch = epochIds[repostSeed % epochIds.length]; // usually not vetoed -> reverts, which is fine
        } else {
            epoch = nextEpoch++;
        }
        uint256[4] memory amts = [bound(a0, 0, 50e6), bound(a1, 0, 50e6), bound(a2, 0, 50e6), bound(a3, 0, 50e6)];
        uint256 sum = amts[0] + amts[1] + amts[2] + amts[3];
        if (sum == 0) amts[0] = sum = 1;
        uint256 total = sum - bound(totalCut, 0, sum - 1);
        amountsOf[epoch] = amts;
        bytes32 root = Merkle4.root(_leaves(epoch));
        vm.prank(publisher);
        dist.post(epoch, root, total);
        if (repostSeed % 4 != 0 || epochIds.length == 0) epochIds.push(epoch);
    }

    function veto(uint256 seed) external {
        if (epochIds.length == 0) return;
        vm.prank(admin);
        dist.veto(epochIds[seed % epochIds.length]);
    }

    function claim(uint256 seed, uint256 who) external {
        if (epochIds.length == 0) return;
        uint256 epoch = epochIds[seed % epochIds.length];
        uint256 i = who % 4;
        uint256 amount = amountsOf[epoch][i];
        dist.claim(epoch, accounts[i], amount, Merkle4.proof(_leaves(epoch), i));
        ghostClaimCount[epoch][i]++;
        ghostPaidOut += amount;
    }

    function expire(uint256 seed) external {
        if (epochIds.length == 0) return;
        dist.expire(epochIds[seed % epochIds.length]);
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + (secs % 3 == 0 ? bound(secs, 1, 200 days) : bound(secs, 1, 2 days)));
    }
}
