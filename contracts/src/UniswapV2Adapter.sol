// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IZeltSwapAdapter} from "./interfaces/IZeltSwapAdapter.sol";

interface IUniswapV2Pair {
    function token0() external view returns (address);

    function token1() external view returns (address);

    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

/// @title UniswapV2Adapter
/// @notice USDC -> ZELT on a single Uniswap-V2-style constant-product pair (the pool ZELT graduated to).
/// `feeBps` is the pool's LP fee (30 = 0.3% for Uniswap V2 forks).
contract UniswapV2Adapter is IZeltSwapAdapter {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 public constant MAX_FEE_BPS = 1_000;

    IUniswapV2Pair public immutable pair;
    address public immutable usdc;
    address public immutable zelt;
    bool internal immutable usdcIsToken0;
    uint256 public immutable feeBps;

    error InvalidPair();
    error InvalidFee();
    error InsufficientOutput();

    constructor(IUniswapV2Pair pair_, address usdc_, address zelt_, uint256 feeBps_) {
        usdcIsToken0 = validate(pair_, usdc_, zelt_, feeBps_);
        pair = pair_;
        usdc = usdc_;
        zelt = zelt_;
        feeBps = feeBps_;
    }

    /// @notice Reverts unless `pair_` trades exactly `usdc_`/`zelt_` and the fee is sane. Usable before deploying.
    /// @return usdcFirst true if USDC is the pair's token0.
    function validate(IUniswapV2Pair pair_, address usdc_, address zelt_, uint256 feeBps_)
        public
        view
        returns (bool usdcFirst)
    {
        if (address(pair_) == address(0) || usdc_ == zelt_) revert InvalidPair();
        address t0 = pair_.token0();
        address t1 = pair_.token1();
        if (!((t0 == usdc_ && t1 == zelt_) || (t0 == zelt_ && t1 == usdc_))) revert InvalidPair();
        if (feeBps_ > MAX_FEE_BPS) revert InvalidFee();
        return t0 == usdc_;
    }

    /// @inheritdoc IZeltSwapAdapter
    function spotOut(uint256 usdcIn) external view returns (uint256) {
        (uint256 rIn, uint256 rOut) = _reserves();
        if (rIn == 0) return 0;
        return usdcIn * rOut / rIn;
    }

    /// @inheritdoc IZeltSwapAdapter
    function swap(uint256 usdcIn, uint256 minOut, address to) external returns (uint256 amountOut) {
        (uint256 rIn, uint256 rOut) = _reserves();
        uint256 inWithFee = usdcIn * (BPS - feeBps);
        amountOut = inWithFee * rOut / (rIn * BPS + inWithFee);
        if (amountOut < minOut) revert InsufficientOutput();
        IERC20(usdc).safeTransferFrom(msg.sender, address(pair), usdcIn);
        (uint256 out0, uint256 out1) = usdcIsToken0 ? (uint256(0), amountOut) : (amountOut, uint256(0));
        pair.swap(out0, out1, to, "");
    }

    function _reserves() internal view returns (uint256 rIn, uint256 rOut) {
        (uint112 r0, uint112 r1,) = pair.getReserves();
        (rIn, rOut) = usdcIsToken0 ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }
}
