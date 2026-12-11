// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IModule, IPolicy, MODULE_TYPE_POLICY, PackedUserOperation} from "./IKernelModules.sol";

/// @title AutoReloadPolicy
/// @notice Kernel v3.3 permission policy for automatic card reloads (backend spec §3.3). Installed on a user's
/// account together with a session-key signer; the keeper holds the session key. Every UserOp signed with that key
/// must be exactly one call, with no value, to `ReloadEscrow.open(cardRef, amount, maxTotal, orderRef)` where
///   - the escrow and cardRef are the ones registered at install (the user's own card),
///   - 0 < amount <= maxTotal <= maxPerReload, and the day's sum of maxTotal stays within dailyCap,
///   - the policy has not expired (expiry at most 90 days after install; renew by reinstalling).
/// `maxTotal` is the most the escrow may pull for that order, cost and fee included (the escrow reverts above it), so
/// maxPerReload and dailyCap bound the USDC that leaves the account per reload and per UTC day, costs and fees
/// included. Even with the session key fully compromised AND a malicious escrow admin (costs and fee raised to their
/// bounds), the most that can leave the account in one UTC day is dailyCap, and only into the escrow for the user's
/// own card (which refunds it if it is not filled).
///
/// The day is declared by the keeper in this policy's signature slot (32 bytes, the UTC day number) and the policy
/// returns a validity window of exactly that day (capped at expiry): the EntryPoint rejects the operation at any other
/// time. That keeps validation free of TIMESTAMP and the policy's storage keyed by the account (ERC-7562), so the
/// session key works through public bundlers too. Spend (the declared maxTotal) is counted at validation, so an
/// `open` that reverts later still uses that day's budget (the safe direction).
/// `floor` and `target` are stored for transparency; only the keeper uses them (the chain cannot see the card balance).
contract AutoReloadPolicy is IPolicy {
    bytes4 internal constant EXECUTE = bytes4(keccak256("execute(bytes32,bytes)")); // Kernel v3 single entry point
    bytes4 internal constant OPEN = bytes4(keccak256("open(bytes32,uint256,uint256,bytes32)")); // ReloadEscrow.open
    uint256 internal constant FAIL = 1;
    uint256 public constant MAX_DURATION = 90 days;

    struct Rules {
        address escrow;
        uint48 expiry;
        uint48 day; // last day spent was counted for
        bytes32 cardRef;
        uint128 floor;
        uint128 target;
        uint128 maxPerReload; // bounds each open's maxTotal (what leaves the account, costs and fees included)
        uint128 dailyCap; // bounds the day's sum of maxTotal
        uint128 spent; // sum of maxTotal on `day`
    }

    /// rules[id][account]: the account is the innermost key, so the slot is account-associated (ERC-7562).
    mapping(bytes32 id => mapping(address account => Rules)) internal _rules;
    mapping(address account => uint256) public installs;

    event AutoReloadInstalled(address indexed account, bytes32 indexed id, bytes32 cardRef, uint48 expiry);
    event AutoReloadRemoved(address indexed account, bytes32 indexed id);

    error InvalidRules();

    /// @param data bytes32 permission id ++ abi.encode(escrow, cardRef, floor, target, maxPerReload, dailyCap, expiry)
    function onInstall(bytes calldata data) external payable {
        bytes32 id = bytes32(data[0:32]);
        if (_rules[id][msg.sender].escrow != address(0)) revert AlreadyInitialized(msg.sender);
        (
            address escrow,
            bytes32 cardRef,
            uint128 floor,
            uint128 target,
            uint128 maxPerReload,
            uint128 dailyCap,
            uint48 expiry
        ) = abi.decode(data[32:], (address, bytes32, uint128, uint128, uint128, uint128, uint48));
        if (
            escrow == address(0) || cardRef == bytes32(0) || maxPerReload == 0 || dailyCap < maxPerReload
                || floor >= target || expiry <= block.timestamp || expiry > block.timestamp + MAX_DURATION
        ) revert InvalidRules();
        _rules[id][msg.sender] = Rules({
            escrow: escrow,
            expiry: expiry,
            day: 0,
            cardRef: cardRef,
            floor: floor,
            target: target,
            maxPerReload: maxPerReload,
            dailyCap: dailyCap,
            spent: 0
        });
        installs[msg.sender]++;
        emit AutoReloadInstalled(msg.sender, id, cardRef, expiry);
    }

    function onUninstall(bytes calldata data) external payable {
        bytes32 id = bytes32(data[0:32]);
        if (_rules[id][msg.sender].escrow == address(0)) revert NotInitialized(msg.sender);
        delete _rules[id][msg.sender];
        installs[msg.sender]--;
        emit AutoReloadRemoved(msg.sender, id);
    }

    function isModuleType(uint256 moduleTypeId) external pure returns (bool) {
        return moduleTypeId == MODULE_TYPE_POLICY;
    }

    function isInitialized(address account) external view returns (bool) {
        return installs[account] != 0;
    }

    function rules(bytes32 id, address account) external view returns (Rules memory) {
        return _rules[id][account];
    }

    /// @notice What `account` may still spend on `day` under permission `id`: dailyCap minus that day's sum of
    /// maxTotal (costs and fees included).
    function remaining(bytes32 id, address account, uint256 day) external view returns (uint256) {
        Rules storage r = _rules[id][account];
        if (r.escrow == address(0)) return 0;
        uint256 spentThatDay = day == r.day ? r.spent : day > r.day ? 0 : r.dailyCap;
        return r.dailyCap - spentThatDay;
    }

    function checkUserOpPolicy(bytes32 id, PackedUserOperation calldata userOp) external payable returns (uint256) {
        Rules storage r = _rules[id][msg.sender];
        if (r.escrow == address(0) || userOp.initCode.length != 0 || userOp.signature.length != 32) return FAIL;

        // execute(bytes32 mode, bytes executionCalldata) with mode 0: one call, revert on failure, no batch/delegatecall
        bytes calldata cd = userOp.callData;
        if (cd.length < 4 + 64 || bytes4(cd[0:4]) != EXECUTE) return FAIL;
        (bytes32 mode, bytes memory exec) = abi.decode(cd[4:], (bytes32, bytes));
        // single execution: target (20) ++ value (32) ++ calldata; open() calldata is exactly 4 + 4 * 32 bytes
        if (mode != bytes32(0) || exec.length != 20 + 32 + 4 + 128) return FAIL;
        address target;
        uint256 value;
        bytes4 selector;
        bytes32 cardRef;
        uint256 amount;
        uint256 maxTotal;
        assembly {
            let p := add(exec, 32)
            target := shr(96, mload(p))
            value := mload(add(p, 20))
            selector := mload(add(p, 52))
            cardRef := mload(add(p, 56))
            amount := mload(add(p, 88))
            maxTotal := mload(add(p, 120))
        }
        if (target != r.escrow || value != 0 || selector != OPEN || cardRef != r.cardRef) return FAIL;
        // maxTotal is what may leave the account (the escrow reverts above it): that is what the caps bound.
        if (amount == 0 || amount > maxTotal || maxTotal > r.maxPerReload) return FAIL;

        uint256 day = uint256(bytes32(userOp.signature[0:32]));
        if (day > type(uint48).max / 1 days || day < r.day) return FAIL;
        uint256 spentToday = day == r.day ? r.spent : 0;
        if (spentToday + maxTotal > r.dailyCap) return FAIL;
        uint256 validAfter = day * 1 days;
        uint256 validUntil = validAfter + 1 days - 1;
        if (validUntil > r.expiry) validUntil = r.expiry;
        if (validUntil < validAfter) return FAIL; // the whole day is after expiry

        r.day = uint48(day);
        r.spent = uint128(spentToday + maxTotal);
        // ERC-4337 validation data: aggregator/sigFailed (160 bits) | validUntil (48) | validAfter (48)
        return (validUntil << 160) | (validAfter << 208);
    }

    /// @notice The session key never signs anything but reload UserOps (no ERC-1271 use).
    function checkSignaturePolicy(bytes32, address, bytes32, bytes calldata) external pure returns (uint256) {
        return FAIL;
    }
}
