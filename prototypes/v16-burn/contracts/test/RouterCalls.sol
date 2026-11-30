// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";

interface IV4RouterExec {
    function executeActions(bytes calldata params) external payable;
}

/// @notice Builds V4Router calls (v4-periphery 1.0.3) for one swap in one pool, as the Universal Router sends them:
/// the swap, then SETTLE_ALL (pay at most a limit) and TAKE_ALL (receive at least a limit). Tests only.
library RouterCalls {
    /// Same layout as IV4Router.ExactInputSingleParams and ExactOutputSingleParams:
    /// exact in (amountIn, amountOutMinimum), exact out (amountOut, amountInMaximum).
    struct SingleSwap {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amount;
        uint128 limit;
        bytes hookData;
    }

    uint8 internal constant SWAP_EXACT_IN_SINGLE = 0x06;
    uint8 internal constant SWAP_EXACT_OUT_SINGLE = 0x08;
    uint8 internal constant SETTLE_ALL = 0x0c;
    uint8 internal constant TAKE_ALL = 0x0f;

    /// @param amount exact in: the amount paid in; exact out: the amount received.
    /// @param limit exact in: the least received; exact out: the most paid in.
    function single(PoolKey memory key, bool zeroForOne, bool exactIn, uint256 amount, uint256 limit)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory actions =
            abi.encodePacked(exactIn ? SWAP_EXACT_IN_SINGLE : SWAP_EXACT_OUT_SINGLE, SETTLE_ALL, TAKE_ALL);
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(SingleSwap(key, zeroForOne, uint128(amount), uint128(limit), ""));
        (Currency cin, Currency cout) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        params[1] = abi.encode(cin, exactIn ? amount : limit);
        params[2] = abi.encode(cout, exactIn ? limit : amount);
        return abi.encode(actions, params);
    }
}
