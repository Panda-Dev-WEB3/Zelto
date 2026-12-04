// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title FeeSplitter
/// @notice Receives Zelto's USDC fee income (ReloadEscrow sends each reload fee here) and splits it by fixed basis
/// points (backend spec §3.4): 80% cashback pool, 10% treasury, 5% ZELTStaking (tier perks only), 5% burn router.
/// Recipients and shares are immutable. Anyone may call `distribute`; rounding dust goes to the cashback pool.
contract FeeSplitter {
    using SafeERC20 for IERC20;

    uint256 public constant CASHBACK_BPS = 8_000;
    uint256 public constant TREASURY_BPS = 1_000;
    uint256 public constant STAKING_BPS = 500;
    uint256 public constant BURN_BPS = 500;
    uint256 internal constant BPS = 10_000;

    IERC20 public immutable usdc;
    address public immutable cashback;
    address public immutable treasury;
    address public immutable staking;
    address public immutable burnRouter;

    event Distributed(uint256 total, uint256 toCashback, uint256 toTreasury, uint256 toStaking, uint256 toBurn);

    error ZeroAddress();
    error NothingToDistribute();

    constructor(IERC20 usdc_, address cashback_, address treasury_, address staking_, address burnRouter_) {
        if (
            address(usdc_) == address(0) || cashback_ == address(0) || treasury_ == address(0)
                || staking_ == address(0) || burnRouter_ == address(0)
        ) revert ZeroAddress();
        usdc = usdc_;
        cashback = cashback_;
        treasury = treasury_;
        staking = staking_;
        burnRouter = burnRouter_;
    }

    /// @notice Splits the splitter's whole USDC balance. Returns the amount distributed.
    function distribute() external returns (uint256 total) {
        total = usdc.balanceOf(address(this));
        if (total == 0) revert NothingToDistribute();
        uint256 toTreasury = total * TREASURY_BPS / BPS;
        uint256 toStaking = total * STAKING_BPS / BPS;
        uint256 toBurn = total * BURN_BPS / BPS;
        uint256 toCashback = total - toTreasury - toStaking - toBurn; // receives the rounding dust
        emit Distributed(total, toCashback, toTreasury, toStaking, toBurn);

        usdc.safeTransfer(cashback, toCashback);
        if (toTreasury != 0) usdc.safeTransfer(treasury, toTreasury);
        if (toStaking != 0) usdc.safeTransfer(staking, toStaking);
        if (toBurn != 0) usdc.safeTransfer(burnRouter, toBurn);
    }
}
