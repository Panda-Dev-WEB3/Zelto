// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IZeltSwapAdapter} from "../../src/interfaces/IZeltSwapAdapter.sol";

/// @notice Minimal Uniswap V2 pair (constant product, 0.3% fee, k check) for tests.
contract MockUniswapV2Pair {
    address public immutable token0;
    address public immutable token1;
    uint112 internal reserve0;
    uint112 internal reserve1;

    constructor(address a, address b) {
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (reserve0, reserve1, 0);
    }

    function sync() public {
        reserve0 = uint112(IERC20(token0).balanceOf(address(this)));
        reserve1 = uint112(IERC20(token1).balanceOf(address(this)));
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata) external {
        require(amount0Out > 0 || amount1Out > 0, "OUTPUT");
        if (amount0Out > 0) IERC20(token0).transfer(to, amount0Out);
        if (amount1Out > 0) IERC20(token1).transfer(to, amount1Out);
        uint256 b0 = IERC20(token0).balanceOf(address(this));
        uint256 b1 = IERC20(token1).balanceOf(address(this));
        uint256 in0 = b0 > reserve0 - amount0Out ? b0 - (reserve0 - amount0Out) : 0;
        uint256 in1 = b1 > reserve1 - amount1Out ? b1 - (reserve1 - amount1Out) : 0;
        require(in0 > 0 || in1 > 0, "INPUT");
        uint256 adj0 = b0 * 1000 - in0 * 3;
        uint256 adj1 = b1 * 1000 - in1 * 3;
        require(adj0 * adj1 >= uint256(reserve0) * reserve1 * 1_000_000, "K");
        sync();
    }
}

/// @notice Adapter that delivers only `payBps` of the spot amount (to prove BurnRouter checks what arrives).
contract MisbehavingAdapter is IZeltSwapAdapter {
    address public immutable usdc;
    address public immutable zelt;
    uint256 public payBps;
    uint256 public spot;

    constructor(address usdc_, address zelt_, uint256 payBps_, uint256 spot_) {
        usdc = usdc_;
        zelt = zelt_;
        payBps = payBps_;
        spot = spot_;
    }

    function spotOut(uint256) external view returns (uint256) {
        return spot;
    }

    function swap(uint256 usdcIn, uint256, address to) external returns (uint256 out) {
        IERC20(usdc).transferFrom(msg.sender, address(this), usdcIn);
        out = spot * payBps / 10_000;
        MintableLike(zelt).mint(to, out);
        return spot; // lies about the amount
    }
}

interface MintableLike {
    function mint(address to, uint256 amount) external;
}

/// @notice Token whose fallback swallows any unknown call, so `burn(uint256)` "succeeds" without burning.
contract MockSilentToken is ERC20 {
    constructor() ERC20("Silent ZELT", "sZELT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    fallback() external {}
}
