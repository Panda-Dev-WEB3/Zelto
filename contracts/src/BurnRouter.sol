// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IZeltSwapAdapter} from "./interfaces/IZeltSwapAdapter.sol";

/// @title BurnRouter
/// @notice Receives FeeSplitter's 5% burn share in USDC and turns it into burned $ZELT (backend spec §3.4).
///   - $ZELT comes from a bonding-curve launchpad. The admin sets the token once, then (after graduation) the
///     swap adapter for its DEX pool once. Until then the USDC simply accumulates; the router never buys on the
///     bonding curve.
///   - A keeper calls `buyAndBurn`. The ZELT that actually arrives must be at least 98% of what the same USDC buys
///     at the pre-trade spot price (2% price-impact cap, LP fee included).
///   - Bought ZELT is burned with the token's `burn(uint256)` if that works, otherwise sent to 0x...dEaD.
///   USDC can leave only through the adapter, and bought ZELT only to burn/dead.
contract BurnRouter is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant KEEPER_ROLE = keccak256("KEEPER_ROLE");
    uint256 public constant MAX_IMPACT_BPS = 200;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant BPS = 10_000;

    IERC20 public immutable usdc;
    IERC20 public zelt;
    IZeltSwapAdapter public adapter;

    event ZeltSet(address zelt);
    event AdapterSet(address adapter);
    event BoughtAndBurned(uint256 usdcIn, uint256 zeltBurned, bool viaBurnFunction);

    error ZeroAddress();
    error InvalidToken();
    error InvalidAdapter();
    error AlreadySet();
    error ZeltNotSet();
    error AdapterNotSet();
    error InvalidAmount();
    error NoLiquidity();
    error PriceImpactTooHigh(uint256 received, uint256 minimum);

    constructor(IERC20 usdc_, address admin, address keeper) {
        if (address(usdc_) == address(0) || admin == address(0) || keeper == address(0)) revert ZeroAddress();
        usdc = usdc_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(KEEPER_ROLE, keeper);
    }

    function setZelt(IERC20 token) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(zelt) != address(0)) revert AlreadySet();
        if (address(token) == address(0) || address(token) == address(usdc)) revert InvalidToken();
        zelt = token;
        emit ZeltSet(address(token));
    }

    /// @notice Sets the swap adapter for ZELT's graduated pool. Once only; it must trade exactly USDC -> ZELT.
    function setAdapter(IZeltSwapAdapter adapter_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(adapter) != address(0)) revert AlreadySet();
        if (address(zelt) == address(0)) revert ZeltNotSet();
        if (adapter_.usdc() != address(usdc) || adapter_.zelt() != address(zelt)) revert InvalidAdapter();
        adapter = adapter_;
        emit AdapterSet(address(adapter_));
    }

    /// @notice Swaps `usdcIn` USDC for ZELT and burns it. `minOut` is raised to the 2% impact floor if lower.
    function buyAndBurn(uint256 usdcIn, uint256 minOut)
        external
        onlyRole(KEEPER_ROLE)
        nonReentrant
        returns (uint256 burned)
    {
        IZeltSwapAdapter a = adapter;
        if (address(a) == address(0)) revert AdapterNotSet();
        if (usdcIn == 0 || usdcIn > usdc.balanceOf(address(this))) revert InvalidAmount();
        uint256 spot = a.spotOut(usdcIn);
        if (spot == 0) revert NoLiquidity();
        uint256 floor = spot * (BPS - MAX_IMPACT_BPS) / BPS;
        if (minOut < floor) minOut = floor;

        IERC20 token = zelt;
        uint256 before = token.balanceOf(address(this));
        usdc.forceApprove(address(a), usdcIn);
        a.swap(usdcIn, minOut, address(this));
        usdc.forceApprove(address(a), 0);
        burned = token.balanceOf(address(this)) - before; // what actually arrived, whatever the adapter reports
        if (burned < minOut) revert PriceImpactTooHigh(burned, minOut);

        (bool ok,) = address(token).call(abi.encodeWithSignature("burn(uint256)", burned));
        uint256 left = token.balanceOf(address(this)) - before;
        if (left != 0) token.safeTransfer(DEAD, left);
        emit BoughtAndBurned(usdcIn, burned, ok && left == 0);
    }
}
