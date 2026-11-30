// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {TransientStateLibrary} from "@uniswap/v4-core/src/libraries/TransientStateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

interface IProbeToken {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IProbeHook {
    function burn(uint256 amount, uint256 minOut) external returns (uint256);
}

/// @notice Test-only: a bare router on Uniswap's PoolManager that trades with its own ETH and tokens.
/// - run(): any list of steps inside one unlock (swaps of any kind, direct burns, sales before paying), then it pays
///   or takes whatever is left open. Right after each swap it records what the hook still owes (must be 0).
/// - payFirstSwap(): the order some integrators use: pay tokens into the PoolManager first (sync, transfer), then
///   swap, then settle.
/// - donate(): tries a donation to the pool.
contract Probe is IUnlockCallback {
    using TransientStateLibrary for IPoolManager;

    struct Step {
        uint8 kind; // 0: swap; 1: direct burn of `amount` tokens through the hook
        bool zeroForOne;
        int256 amountSpecified; // negative: exact in
    }

    IPoolManager public immutable pm;
    int256 public hookDelta0;
    int256 public hookDelta1;
    uint256 public maxHookOpen; // the most the hook owed or was owed right after any swap, either currency
    int256 public lastAmount0;
    int256 public lastAmount1;

    constructor(IPoolManager pm_) {
        pm = pm_;
    }

    receive() external payable {}

    /// @notice Runs `steps` in one unlock with this probe's own ETH and tokens, then settles everything still open.
    function run(PoolKey calldata key, address hook, Step[] calldata steps) external payable {
        maxHookOpen = 0;
        pm.unlock(abi.encode(uint8(1), abi.encode(key, hook, steps)));
    }

    function payFirstSwap(PoolKey calldata key, bool zeroForOne, int256 amountSpecified, uint256 payAmount) external payable {
        pm.unlock(abi.encode(uint8(2), abi.encode(key, zeroForOne, amountSpecified, payAmount)));
    }

    function donate(PoolKey calldata key, uint256 amount0, uint256 amount1) external payable {
        pm.unlock(abi.encode(uint8(3), abi.encode(key, amount0, amount1)));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "PM");
        (uint8 mode, bytes memory inner) = abi.decode(data, (uint8, bytes));
        if (mode == 1) {
            (PoolKey memory key, address hook, Step[] memory steps) = abi.decode(inner, (PoolKey, address, Step[]));
            for (uint256 i; i < steps.length; i++) {
                Step memory s = steps[i];
                if (s.kind == 0) {
                    BalanceDelta d = pm.swap(
                        key,
                        SwapParams(s.zeroForOne, s.amountSpecified, s.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
                        ""
                    );
                    lastAmount0 = d.amount0();
                    lastAmount1 = d.amount1();
                    hookDelta0 = pm.currencyDelta(hook, key.currency0);
                    hookDelta1 = pm.currencyDelta(hook, key.currency1);
                    uint256 a = _abs(hookDelta0) > _abs(hookDelta1) ? _abs(hookDelta0) : _abs(hookDelta1);
                    if (a > maxHookOpen) maxHookOpen = a;
                } else {
                    IProbeToken(Currency.unwrap(key.currency1)).approve(hook, type(uint256).max);
                    IProbeHook(hook).burn(uint256(s.amountSpecified), 0);
                }
            }
            _resolve(key.currency0);
            _resolve(key.currency1);
        } else if (mode == 2) {
            (PoolKey memory key, bool zeroForOne, int256 amountSpecified, uint256 payAmount) =
                abi.decode(inner, (PoolKey, bool, int256, uint256));
            pm.sync(key.currency1);
            require(IProbeToken(Currency.unwrap(key.currency1)).transfer(address(pm), payAmount), "PAY");
            pm.swap(key, SwapParams(zeroForOne, amountSpecified, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), "");
            pm.settle();
            _resolve(key.currency0);
            _resolve(key.currency1);
        } else {
            (PoolKey memory key, uint256 a0, uint256 a1) = abi.decode(inner, (PoolKey, uint256, uint256));
            pm.donate(key, a0, a1, "");
            _resolve(key.currency0);
            _resolve(key.currency1);
        }
        return "";
    }

    function _resolve(Currency c) private {
        int256 d = pm.currencyDelta(address(this), c);
        if (d < 0) {
            if (Currency.unwrap(c) == address(0)) {
                pm.settle{value: uint256(-d)}();
            } else {
                pm.sync(c);
                require(IProbeToken(Currency.unwrap(c)).transfer(address(pm), uint256(-d)), "PAY");
                pm.settle();
            }
        } else if (d > 0) {
            pm.take(c, address(this), uint256(d));
        }
    }

    function _abs(int256 x) private pure returns (uint256) {
        return x < 0 ? uint256(-x) : uint256(x);
    }
}

/// @notice A holder whose ETH receipt from a burn re-enters: another burn, then a buy through V4Router.
contract Reenterer {
    address public immutable hook;
    address public immutable token;
    address public immutable router;
    bytes public routerCall;
    bool private inside;
    bytes4 public burnErr;
    bytes public swapRevert;
    bool public burnOk;
    bool public swapOk;

    constructor(address hook_, address token_, address router_) {
        hook = hook_;
        token = token_;
        router = router_;
    }

    function attack(uint256 amount, bytes calldata routerCall_) external returns (uint256) {
        routerCall = routerCall_;
        IProbeToken(token).approve(hook, type(uint256).max);
        return IProbeHook(hook).burn(amount, 0);
    }

    receive() external payable {
        if (msg.sender != hook || inside) return;
        inside = true;
        try IProbeHook(hook).burn(1e18, 0) {
            burnOk = true;
        } catch (bytes memory r) {
            burnErr = bytes4(r);
        }
        (bool ok, bytes memory r2) = router.call{value: 1e15}(routerCall);
        swapOk = ok;
        swapRevert = r2;
    }
}

/// @notice Sends ETH to `to` by self-destruct, so it cannot be refused.
contract ForceSend {
    constructor(address payable to) payable {
        selfdestruct(to);
    }
}
