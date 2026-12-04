// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IModule, ISigner, MODULE_TYPE_SIGNER, PackedUserOperation} from "./IKernelModules.sol";

/// @title SessionKeySigner
/// @notice Kernel v3.3 permission signer: a UserOp is valid if the session key signed its hash (EIP-191 over the
/// userOpHash). It never validates ERC-1271 signatures, so the session key cannot sign permits, logins or orders.
contract SessionKeySigner is ISigner {
    uint256 internal constant FAIL = 1;

    /// keys[id][account]: account-associated storage (ERC-7562).
    mapping(bytes32 id => mapping(address account => address)) public keys;
    mapping(address account => uint256) public installs;

    event SessionKeyInstalled(address indexed account, bytes32 indexed id, address key);
    event SessionKeyRemoved(address indexed account, bytes32 indexed id);

    error InvalidKey();

    /// @param data bytes32 permission id ++ the session key address (20 bytes)
    function onInstall(bytes calldata data) external payable {
        bytes32 id = bytes32(data[0:32]);
        if (keys[id][msg.sender] != address(0)) revert AlreadyInitialized(msg.sender);
        if (data.length != 52) revert InvalidKey();
        address key = address(bytes20(data[32:52]));
        if (key == address(0)) revert InvalidKey();
        keys[id][msg.sender] = key;
        installs[msg.sender]++;
        emit SessionKeyInstalled(msg.sender, id, key);
    }

    function onUninstall(bytes calldata data) external payable {
        bytes32 id = bytes32(data[0:32]);
        if (keys[id][msg.sender] == address(0)) revert NotInitialized(msg.sender);
        delete keys[id][msg.sender];
        installs[msg.sender]--;
        emit SessionKeyRemoved(msg.sender, id);
    }

    function isModuleType(uint256 moduleTypeId) external pure returns (bool) {
        return moduleTypeId == MODULE_TYPE_SIGNER;
    }

    function isInitialized(address account) external view returns (bool) {
        return installs[account] != 0;
    }

    function checkUserOpSignature(bytes32 id, PackedUserOperation calldata userOp, bytes32 userOpHash)
        external
        payable
        returns (uint256)
    {
        address key = keys[id][msg.sender];
        if (key == address(0)) return FAIL;
        (address signer, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(MessageHashUtils.toEthSignedMessageHash(userOpHash), userOp.signature);
        return err == ECDSA.RecoverError.NoError && signer == key ? 0 : FAIL;
    }

    function checkSignature(bytes32, address, bytes32, bytes calldata) external pure returns (bytes4) {
        return 0xffffffff;
    }
}
