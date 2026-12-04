// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Four-leaf Merkle tree with OpenZeppelin's sorted-pair hashing, for tests.
library Merkle4 {
    function hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function root(bytes32[4] memory l) internal pure returns (bytes32) {
        return hashPair(hashPair(l[0], l[1]), hashPair(l[2], l[3]));
    }

    function proof(bytes32[4] memory l, uint256 i) internal pure returns (bytes32[] memory p) {
        p = new bytes32[](2);
        if (i == 0) (p[0], p[1]) = (l[1], hashPair(l[2], l[3]));
        else if (i == 1) (p[0], p[1]) = (l[0], hashPair(l[2], l[3]));
        else if (i == 2) (p[0], p[1]) = (l[3], hashPair(l[0], l[1]));
        else (p[0], p[1]) = (l[2], hashPair(l[0], l[1]));
    }
}
