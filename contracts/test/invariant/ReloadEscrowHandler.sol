// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {MockUSDC} from "../../src/test-tokens/MockUSDC.sol";

/// @notice Drives ReloadEscrow with bounded random actions and keeps ghost state for the invariants.
/// A reverting action reverts its own ghost updates, so ghost state only reflects calls that went through.
contract ReloadEscrowHandler is Test {
    ReloadEscrow public immutable escrow;
    MockUSDC public immutable usdc;
    address public immutable admin;
    address public immutable filler;
    address public immutable pauser;

    address[] public actors;
    uint256[] public days_;
    mapping(uint256 day => bool) internal dayTouched;

    /// @dev Terminal status seen by the handler (Filled or Refunded); never allowed to change afterwards.
    mapping(uint256 id => ReloadEscrow.Status) public ghostTerminal;
    /// @dev Highest cap in force at any successful `open` on that day.
    mapping(uint256 day => uint256) public ghostMaxPerAccountDay;
    mapping(uint256 day => uint256) public ghostMaxGlobalDay;

    uint256 public ghostMinted;
    uint256 public ghostFilledAmount;
    uint256 public ghostFilledFee;
    uint256 internal refCounter;

    mapping(bytes32 action => uint256) public calls;

    constructor(ReloadEscrow escrow_, MockUSDC usdc_, address admin_, address filler_, address pauser_) {
        escrow = escrow_;
        usdc = usdc_;
        admin = admin_;
        filler = filler_;
        pauser = pauser_;
        for (uint256 i = 0; i < 5; i++) {
            address a = makeAddr(string(abi.encodePacked("actor", vm.toString(i))));
            actors.push(a);
            usdc.mint(a, 1_000_000e6);
            ghostMinted += 1_000_000e6;
            vm.prank(a);
            usdc.approve(address(escrow), type(uint256).max);
        }
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function dayCount() external view returns (uint256) {
        return days_.length;
    }

    // ------------------------------------------------------------------ actions

    function open(uint256 actorSeed, uint256 amount, uint256 refSeed) external {
        address actor = actors[actorSeed % actors.length];
        ReloadEscrow.Config memory c = escrow.config();
        amount = bound(amount, c.minReload, c.perReload);
        // Mostly fresh order refs; sometimes reuse one, which must revert.
        bytes32 ref = refSeed % 8 == 0 && refCounter > 0
            ? keccak256(abi.encode(refSeed % refCounter))
            : keccak256(abi.encode(++refCounter));

        uint256 day = block.timestamp / 1 days;
        if (c.perAccountDay > ghostMaxPerAccountDay[day]) ghostMaxPerAccountDay[day] = c.perAccountDay;
        if (c.globalDay > ghostMaxGlobalDay[day]) ghostMaxGlobalDay[day] = c.globalDay;
        if (!dayTouched[day]) {
            dayTouched[day] = true;
            days_.push(day);
        }

        (,, uint256 total) = escrow.quote(amount);
        vm.prank(actor);
        escrow.open(keccak256(abi.encode("card", actor)), amount, total, ref);
        calls["open"]++;
    }

    function fill(uint256 idSeed, bytes32 providerRef) external {
        uint256 id = _pickId(idSeed);
        if (providerRef == bytes32(0)) providerRef = bytes32(uint256(1));
        ReloadEscrow.Order memory o = escrow.orders(id);
        vm.prank(filler);
        escrow.fill(id, providerRef);
        ghostTerminal[id] = ReloadEscrow.Status.Filled;
        ghostFilledAmount += uint256(o.amount) + o.cost; // settlement receives amount + supplier cost
        ghostFilledFee += o.fee;
        calls["fill"]++;
    }

    function refund(uint256 idSeed, uint256 callerSeed) external {
        uint256 id = _pickId(idSeed);
        vm.prank(actors[callerSeed % actors.length]); // anyone, often not the owner
        escrow.refund(id);
        ghostTerminal[id] = ReloadEscrow.Status.Refunded;
        calls["refund"]++;
    }

    /// @dev Mostly short steps (orders stay fillable), sometimes long ones (deadlines, day rollovers, config delay).
    function warp(uint256 secs) external {
        vm.warp(block.timestamp + (secs % 4 == 0 ? bound(secs, 1, 3 days) : bound(secs, 1, 10 minutes)));
        calls["warp"]++;
    }

    function proposeConfig(uint256 minR, uint256 perR, uint256 perDay, uint256 global, uint256 timeout, uint256 fee)
        external
    {
        ReloadEscrow.Config memory c;
        c.minReload = uint128(bound(minR, 1, 100e6));
        c.perReload = uint128(bound(perR, c.minReload, 1_000e6));
        c.perAccountDay = uint128(bound(perDay, c.perReload, 5_000e6));
        c.globalDay = uint128(bound(global, c.perAccountDay, 20_000e6));
        c.timeout = uint64(bound(timeout, escrow.MIN_TIMEOUT(), escrow.MAX_TIMEOUT()));
        c.feeBps = uint16(bound(fee, 0, escrow.MAX_FEE_BPS()));
        c.costBps = uint16(bound(fee >> 16, 0, escrow.MAX_COST_BPS()));
        c.costFlat = uint128(bound(fee >> 32, 0, escrow.MAX_COST_FLAT()));
        vm.prank(admin);
        escrow.proposeConfig(c);
        calls["proposeConfig"]++;
    }

    function executeConfig() external {
        escrow.executeConfig();
        calls["executeConfig"]++;
    }

    function cancelConfig() external {
        vm.prank(admin);
        escrow.cancelConfig();
        calls["cancelConfig"]++;
    }

    function pause() external {
        vm.prank(pauser);
        escrow.pause();
        calls["pause"]++;
    }

    function unpause() external {
        vm.prank(admin);
        escrow.unpause();
        calls["unpause"]++;
    }

    function _pickId(uint256 seed) internal view returns (uint256) {
        uint256 next = escrow.nextId();
        // ids 1..next-1 exist; include `next` (does not exist yet) so unknown ids are exercised too.
        return next == 1 ? 1 : 1 + (seed % next);
    }
}
