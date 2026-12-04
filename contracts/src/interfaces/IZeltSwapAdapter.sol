// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Swaps USDC for ZELT on the pool $ZELT graduated to. One adapter per venue; BurnRouter sets one, once.
interface IZeltSwapAdapter {
    function usdc() external view returns (address);

    function zelt() external view returns (address);

    /// @notice ZELT that `usdcIn` buys at the pool's current marginal price (no price impact, no LP fee).
    function spotOut(uint256 usdcIn) external view returns (uint256);

    /// @notice Pulls `usdcIn` USDC from the caller, swaps it on the pool and sends the ZELT to `to`.
    /// Reverts if fewer than `minOut` ZELT come out.
    function swap(uint256 usdcIn, uint256 minOut, address to) external returns (uint256 amountOut);
}
