// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title NumberRegistry
/// @notice 8-digit Zelto numbers for pay-a-user (backend spec §3.6). An account registers itself (the app batches
/// `register` into the first deposit UserOp); there is no admin and numbers cannot be transferred.
/// A number is 7 pseudo-random digits (first digit non-zero) followed by a Luhn check digit, so any single mistyped
/// digit is rejected before a lookup. Numbers contain no dot, so they cannot collide with `.ely` / `.hl` names.
/// @dev `salt` is chosen by the caller so nobody can precompute and squat an account's candidate numbers.
contract NumberRegistry {
    // Storage layout is relied on by tests: numberOf = slot 0, accountOf = slot 1.
    mapping(address account => uint32 number) public numberOf;
    mapping(uint32 number => address account) public accountOf;

    uint256 public constant MAX_ATTEMPTS = 16;

    event Registered(address indexed account, uint32 indexed number);

    error AlreadyRegistered();
    error NoNumberAvailable();
    error InvalidNumber(uint32 number);
    error UnknownNumber(uint32 number);

    /// @notice Assigns the caller a number. Retry with another salt in the (unlikely) NoNumberAvailable case.
    function register(uint256 salt) external returns (uint32 number) {
        if (numberOf[msg.sender] != 0) revert AlreadyRegistered();
        for (uint256 i = 0; i < MAX_ATTEMPTS; i++) {
            number = candidate(msg.sender, salt, i);
            if (accountOf[number] == address(0)) {
                numberOf[msg.sender] = number;
                accountOf[number] = msg.sender;
                emit Registered(msg.sender, number);
                return number;
            }
        }
        revert NoNumberAvailable();
    }

    /// @notice The account behind a number; reverts on malformed or unassigned numbers.
    function resolve(uint32 number) external view returns (address account) {
        if (!isValid(number)) revert InvalidNumber(number);
        account = accountOf[number];
        if (account == address(0)) revert UnknownNumber(number);
    }

    /// @notice The `attempt`-th number `account` would get with `salt`.
    function candidate(address account, uint256 salt, uint256 attempt) public view returns (uint32) {
        uint256 payload =
            1_000_000 + uint256(keccak256(abi.encode(block.chainid, account, salt, attempt))) % 9_000_000;
        return uint32(payload * 10 + luhnCheckDigit(payload));
    }

    /// @notice True for an 8-digit number whose last digit is the Luhn check digit of the first seven.
    function isValid(uint32 number) public pure returns (bool) {
        return number >= 10_000_000 && number <= 99_999_999 && luhnCheckDigit(number / 10) == number % 10;
    }

    /// @notice Luhn (mod 10) check digit for `payload`.
    function luhnCheckDigit(uint256 payload) public pure returns (uint256) {
        uint256 sum;
        bool double = true; // the digit next to the check digit is doubled
        while (payload != 0) {
            uint256 d = payload % 10;
            if (double) {
                d *= 2;
                if (d > 9) d -= 9;
            }
            sum += d;
            double = !double;
            payload /= 10;
        }
        return (10 - (sum % 10)) % 10;
    }
}
