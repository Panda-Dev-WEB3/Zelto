// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {NumberRegistry} from "../src/NumberRegistry.sol";

contract NumberRegistryTest is Test {
    NumberRegistry internal registry;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        registry = new NumberRegistry();
    }

    function test_luhn_knownVectors() public view {
        // 7992739871 -> check digit 3 (classic Luhn example); 1234567 -> 4
        assertEq(registry.luhnCheckDigit(7_992_739_871), 3);
        assertEq(registry.luhnCheckDigit(1_234_567), 4);
        assertTrue(registry.isValid(12_345_674));
        assertFalse(registry.isValid(12_345_675)); // wrong check digit
        assertFalse(registry.isValid(2_345_674)); // 7 digits
        assertFalse(registry.isValid(123_456_741)); // 9 digits
    }

    function test_register_assignsValidEightDigitNumber() public {
        vm.prank(alice);
        uint32 n = registry.register(1);
        assertTrue(n >= 10_000_000 && n <= 99_999_999);
        assertTrue(registry.isValid(n));
        assertEq(registry.numberOf(alice), n);
        assertEq(registry.accountOf(n), alice);
        assertEq(registry.resolve(n), alice);
    }

    function test_register_emits() public {
        uint32 expected = registry.candidate(alice, 7, 0);
        vm.expectEmit(address(registry));
        emit NumberRegistry.Registered(alice, expected);
        vm.prank(alice);
        registry.register(7);
    }

    function test_register_onlyOncePerAccount() public {
        vm.startPrank(alice);
        registry.register(1);
        vm.expectRevert(NumberRegistry.AlreadyRegistered.selector);
        registry.register(2);
        vm.stopPrank();
    }

    function test_register_skipsTakenCandidates() public {
        // Make bob's first candidate (salt 5) already taken by planting it in storage via a registration
        // from an address whose first candidate matches: simulate by writing storage directly.
        uint32 taken = registry.candidate(bob, 5, 0);
        // accountOf is the second mapping (slot 1): mapping(uint32 => address)
        bytes32 slot = keccak256(abi.encode(uint256(taken), uint256(1)));
        vm.store(address(registry), slot, bytes32(uint256(uint160(alice))));
        assertEq(registry.accountOf(taken), alice);

        vm.prank(bob);
        uint32 n = registry.register(5);
        assertEq(n, registry.candidate(bob, 5, 1));
        assertTrue(n != taken);
    }

    function test_register_revertsWhenAllCandidatesTaken() public {
        for (uint256 i = 0; i < registry.MAX_ATTEMPTS(); i++) {
            uint32 c = registry.candidate(bob, 9, i);
            vm.store(address(registry), keccak256(abi.encode(uint256(c), uint256(1))), bytes32(uint256(1)));
        }
        vm.prank(bob);
        vm.expectRevert(NumberRegistry.NoNumberAvailable.selector);
        registry.register(9);
        // another salt works
        vm.prank(bob);
        registry.register(10);
    }

    function test_resolve_revertsOnInvalidNumber() public {
        vm.expectRevert(abi.encodeWithSelector(NumberRegistry.InvalidNumber.selector, uint32(12_345_675)));
        registry.resolve(12_345_675);
    }

    function test_resolve_revertsOnUnknownNumber() public {
        vm.expectRevert(abi.encodeWithSelector(NumberRegistry.UnknownNumber.selector, uint32(12_345_674)));
        registry.resolve(12_345_674);
    }

    function testFuzz_candidatesAreValid(address account, uint256 salt, uint8 attempt) public view {
        uint32 n = registry.candidate(account, salt, attempt);
        assertTrue(registry.isValid(n));
    }

    function testFuzz_singleDigitTypoDetected(uint256 salt, uint8 position, uint8 delta) public {
        vm.prank(alice);
        uint32 n = registry.register(salt);
        uint256 pos = bound(position, 0, 7);
        uint256 d = bound(delta, 1, 9);
        uint256 p = 10 ** pos;
        uint256 digit = (uint256(n) / p) % 10;
        uint256 typo = uint256(n) - digit * p + ((digit + d) % 10) * p;
        // Luhn catches every single-digit substitution
        assertFalse(registry.isValid(uint32(typo)));
    }
}
