// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

interface IFuzzToken {
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function burn(uint256 amount) external;
}

interface IFuzzHook {
    function burn(uint256 amount, uint256 minOut) external returns (uint256);
    function poolEth() external view returns (uint256);
    function poolTokens() external view returns (uint256);
    function holders() external view returns (uint256);
    function poolId() external view returns (PoolId);
    function poolKey() external view returns (PoolKey memory);
    function position() external view returns (uint128, uint256, uint256, uint256, uint256);
}

/// @notice Test-only: one holder or LP with its own ETH and tokens. It trades and changes its own liquidity straight
/// on Uniswap's PoolManager (its own unlock), burns through the hook, and can run several of its own calls in one
/// transaction (multi), for example a swap, a burn and a swap back.
contract FuzzActor is IUnlockCallback {
    IPoolManager public immutable pm;
    address public immutable boss;

    constructor(IPoolManager pm_, address boss_) {
        pm = pm_;
        boss = boss_;
    }

    modifier onlyBoss() {
        require(msg.sender == boss || msg.sender == address(this), "BOSS");
        _;
    }

    receive() external payable {}

    /// @return d0 the actor's ETH change, d1 its token change (negative: paid)
    function swap(PoolKey calldata key, bool zeroForOne, int256 amountSpecified) public onlyBoss returns (int256 d0, int256 d1) {
        return abi.decode(pm.unlock(abi.encode(uint8(0), abi.encode(key, zeroForOne, amountSpecified))), (int256, int256));
    }

    function modify(PoolKey calldata key, int24 lower, int24 upper, int256 liquidityDelta)
        public
        onlyBoss
        returns (int256 d0, int256 d1)
    {
        return abi.decode(pm.unlock(abi.encode(uint8(1), abi.encode(key, lower, upper, liquidityDelta))), (int256, int256));
    }

    function burnAt(address hook, address token, uint256 amount) public onlyBoss returns (uint256) {
        IFuzzToken(token).approve(hook, amount);
        return IFuzzHook(hook).burn(amount, 0);
    }

    function call(address target, bytes calldata data) public onlyBoss returns (bytes memory r) {
        bool ok;
        (ok, r) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(r, 32), mload(r))
            }
        }
    }

    function multi(bytes[] calldata calls) external onlyBoss returns (bytes[] memory r) {
        r = new bytes[](calls.length);
        for (uint256 i; i < calls.length; i++) {
            (bool ok, bytes memory out) = address(this).call(calls[i]);
            if (!ok) {
                assembly {
                    revert(add(out, 32), mload(out))
                }
            }
            r[i] = out;
        }
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "PM");
        (uint8 kind, bytes memory inner) = abi.decode(data, (uint8, bytes));
        PoolKey memory key;
        BalanceDelta d;
        if (kind == 0) {
            bool zeroForOne;
            int256 amount;
            (key, zeroForOne, amount) = abi.decode(inner, (PoolKey, bool, int256));
            d = pm.swap(
                key, SwapParams(zeroForOne, amount, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), ""
            );
        } else {
            int24 lower;
            int24 upper;
            int256 liq;
            (key, lower, upper, liq) = abi.decode(inner, (PoolKey, int24, int24, int256));
            (d,) = pm.modifyLiquidity(key, ModifyLiquidityParams(lower, upper, liq, bytes32(0)), "");
        }
        _resolve(key.currency0, d.amount0());
        _resolve(key.currency1, d.amount1());
        return abi.encode(int256(d.amount0()), int256(d.amount1()));
    }

    function _resolve(Currency c, int128 a) private {
        if (a < 0) {
            uint256 owe = uint256(uint128(-a));
            if (Currency.unwrap(c) == address(0)) {
                pm.settle{value: owe}();
            } else {
                pm.sync(c);
                require(IFuzzToken(Currency.unwrap(c)).transfer(address(pm), owe), "PAY");
                pm.settle();
            }
        } else if (a > 0) {
            pm.take(c, address(this), uint256(uint128(a)));
        }
    }
}

/// @notice Test-only fuzz on real Uniswap V4: random buys and sells (exact in and exact out), burns, burns outside
/// the hook, sends to the dead address, transfers, other LPs adding and removing their own liquidity, and round
/// trips. Checks after every action, counted in `t` (see the indexes below); the test prints them.
contract BurnFuzz {
    using StateLibrary for IPoolManager;

    uint256 internal constant N = 6;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant Q96 = 1 << 96;

    // counters
    uint256 internal constant ACTIONS = 0;
    uint256 internal constant BUYS = 1;
    uint256 internal constant SELLS = 2;
    uint256 internal constant BURNS = 3;
    uint256 internal constant OUTSIDE_BURNS = 4;
    uint256 internal constant DEAD_SENDS = 5;
    uint256 internal constant TRANSFERS = 6;
    uint256 internal constant LP_ADDS = 7;
    uint256 internal constant LP_REMOVES = 8;
    uint256 internal constant ROUND_TRIPS = 9;
    uint256 internal constant REFUSED = 10;
    uint256 internal constant BURN_EXACT = 11;
    uint256 internal constant BURN_MAX_SHORT = 12;
    uint256 internal constant BAD_PAYOUT = 13; // over the formula, or more than 2 wei under it
    uint256 internal constant BURN_MOVED_PRICE = 14;
    uint256 internal constant SHARE_DOWN = 15; // an action that must not lower anyone's share did
    uint256 internal constant BURN_MAX_SHARE_UP = 16; // wei, all other holders together
    uint256 internal constant ROUND_TRIP_GAINED = 17;
    uint256 internal constant ROUND_TRIPS_CHECKED = 18; // started with the price at or above the share
    uint256 internal constant ROUND_TRIPS_BELOW_SHARE = 19; // started with the price below the share
    uint256 internal constant LP_MOVED_SHARE = 20;
    uint256 internal constant END_MAX_ETH = 21; // most ETH left after everyone burned (wei)
    uint256 internal constant END_LIQUIDITY_LEFT = 22; // lives ending with hook liquidity
    uint256 internal constant LIVES = 23;
    uint256 internal constant END_MAX_HOLDERS = 24;
    uint256 internal constant END_BURNS = 25;
    uint256 internal constant BELOW_SHARE_GAIN_MAX = 26; // the most a round trip made when the price started below the
    // share, as a part of the pool's ETH at its start (1e18 = all of it)
    uint256 internal constant SWAP_ROUND_TRIPS = 27;
    uint256 internal constant BURNS_BELOW_SHARE = 28; // burns made while the price was below the share
    uint256 internal constant LIVES_POOL_HEAVY = 29; // lives whose pool opened with more pool tokens than holders' tokens
    uint256 internal constant BELOW_SHARE_GAINED = 30; // round trips that started below the share and gained
    uint256 internal constant COUNTERS = 31;

    IPoolManager public immutable pm;
    FuzzActor[N] public actors;
    uint256[COUNTERS] internal t;
    int256 public roundTripBest = type(int256).min;

    IFuzzHook public hook;
    IFuzzToken public token;
    PoolKey internal key;
    uint256 internal rng;
    mapping(uint256 => int24) internal lpLower;
    mapping(uint256 => int24) internal lpUpper;
    mapping(uint256 => uint128) internal lpLiquidity;

    // An outsider acting alone: every run starts with no tokens, buys, sells and burns at random, then burns whatever it
    // still holds. Each run is undone afterwards (it ends by reverting with its result).
    FuzzActor public immutable lone;
    uint256 public loneRuns;
    uint256 public loneRefused;
    uint256 public loneActions;
    uint256 public loneGained; // runs that ended with more ETH than they started with
    int256 public loneBest = type(int256).min; // the best run's ETH change (wei)
    uint256 public loneOthersDown; // runs after which all other holders' burns together would pay less

    error LoneResult(int256 gain, uint256 othersBefore, uint256 othersAfter, uint256 actions);

    constructor(IPoolManager pm_) {
        pm = pm_;
        for (uint256 i; i < N; i++) actors[i] = new FuzzActor(pm_, address(this));
        lone = new FuzzActor(pm_, address(this));
    }

    function loneReset() external {
        (loneRuns, loneRefused, loneActions, loneGained, loneOthersDown) = (0, 0, 0, 0, 0);
        loneBest = type(int256).min;
    }

    /// @notice `n` runs of the outsider alone on `hook_`'s pool, each undone afterwards.
    function lonely(address hook_, uint256 n, uint256 seed) external {
        hook = IFuzzHook(hook_);
        key = hook.poolKey();
        token = IFuzzToken(Currency.unwrap(key.currency1));
        for (uint256 i; i < n; i++) {
            try this.loneRun(uint256(keccak256(abi.encode(seed, i)))) {
                loneRefused++; // never: a run always reverts with its result
            } catch (bytes memory d) {
                bytes32 w;
                if (d.length == 132) {
                    assembly {
                        w := mload(add(d, 32))
                    }
                }
                if (bytes4(w) != LoneResult.selector) {
                    loneRefused++;
                    continue;
                }
                int256 gain;
                uint256 before;
                uint256 afterwards;
                uint256 acts;
                assembly {
                    gain := mload(add(d, 36))
                    before := mload(add(d, 68))
                    afterwards := mload(add(d, 100))
                    acts := mload(add(d, 132))
                }
                loneRuns++;
                loneActions += acts;
                if (gain > 0) loneGained++;
                if (gain > loneBest) loneBest = gain;
                if (afterwards < before) loneOthersDown++;
            }
        }
    }

    function loneRun(uint256 r) external {
        require(msg.sender == address(this), "SELF");
        uint256 before = _othersPay();
        uint256 eth0 = address(lone).balance;
        uint256 n = 1 + r % 8;
        uint256 acts;
        for (uint256 k; k < n; k++) {
            uint256 ri = uint256(keccak256(abi.encode(r, k)));
            uint256 held = token.balanceOf(address(lone));
            uint256 kind = ri % 10;
            if (kind < 4 || held == 0) {
                uint256 e = (hook.poolEth() * (1 + (ri >> 24) % 2000)) / 1000 + 1; // 0.1% to 200% of the pool's ETH
                lone.swap(key, true, -int256(e));
            } else {
                uint256 q = (held * (1 + (ri >> 8) % 1000)) / 1000;
                if (q == 0) q = held;
                if (kind < 7) lone.swap(key, false, -int256(q));
                else lone.burnAt(address(hook), address(token), q);
            }
            acts++;
        }
        uint256 left = token.balanceOf(address(lone));
        if (left != 0) {
            lone.burnAt(address(hook), address(token), left);
            acts++;
        }
        revert LoneResult(int256(address(lone).balance) - int256(eth0), before, _othersPay(), acts);
    }

    /// What all holders together would get by burning everything they hold now: the pool's ETH.
    function _othersPay() private view returns (uint256) {
        return hook.poolEth();
    }

    function actorList() external view returns (address[N] memory a) {
        for (uint256 i; i < N; i++) a[i] = address(actors[i]);
    }

    function counters() external view returns (uint256[COUNTERS] memory) {
        return t;
    }

    function begin(address hook_, uint256 seed) external {
        hook = IFuzzHook(hook_);
        key = hook.poolKey();
        token = IFuzzToken(Currency.unwrap(key.currency1));
        rng = seed;
        for (uint256 i; i < N; i++) lpLiquidity[i] = 0;
        t[LIVES]++;
        if (hook.poolTokens() > hook.holders()) t[LIVES_POOL_HEAVY]++;
    }

    function steps(uint256 n) external {
        for (uint256 i; i < n; i++) {
            uint256 r = _rand();
            t[ACTIONS]++;
            try this.act(r) {} catch {
                t[REFUSED]++;
            }
        }
    }

    /// @notice Every LP takes its liquidity out, then every holder burns everything, then the pool is measured.
    function finish() external {
        for (uint256 i; i < N; i++) {
            if (lpLiquidity[i] != 0) {
                actors[i].modify(key, lpLower[i], lpUpper[i], -int256(uint256(lpLiquidity[i])));
                lpLiquidity[i] = 0;
            }
        }
        for (uint256 i; i < N; i++) {
            uint256 b = token.balanceOf(address(actors[i]));
            if (b != 0) {
                (uint256 e0, uint256 s0,) = _snap();
                uint256 f = _burnPays(e0, s0, b);
                uint256 out = actors[i].burnAt(address(hook), address(token), b);
                if (out > f || f - out > 2) t[BAD_PAYOUT]++;
                t[END_BURNS]++;
            }
        }
        (uint128 liq,,,,) = hook.position();
        uint256 e = hook.poolEth();
        if (liq != 0) t[END_LIQUIDITY_LEFT]++;
        if (e > t[END_MAX_ETH]) t[END_MAX_ETH] = e;
        uint256 s = hook.holders();
        if (s > t[END_MAX_HOLDERS]) t[END_MAX_HOLDERS] = s;
    }

    // ------------------------------------------------------------------------------------------------------------

    function act(uint256 r) external {
        require(msg.sender == address(this), "SELF");
        uint256 kind = r % 100;
        uint256 a = (r >> 8) % N;
        FuzzActor x = actors[a];
        uint256 r2 = uint256(keccak256(abi.encode(r, 1)));
        if (kind < 12) _buyIn(x, r2);
        else if (kind < 18) _buyOut(x, r2);
        else if (kind < 30) _sellIn(x, r2);
        else if (kind < 36) _sellOut(x, r2);
        else if (kind < 54) _burn(x, r2);
        else if (kind < 58) _outsideBurn(x, r2, false);
        else if (kind < 61) _outsideBurn(x, r2, true);
        else if (kind < 66) _transfer(x, actors[(a + 1 + (r2 % (N - 1))) % N], r2);
        else if (kind < 72) _lpAdd(a, r2);
        else if (kind < 77) _lpRemove(a);
        else if (kind < 82) _roundTripSwap(x, r2);
        else if (kind < 88) _roundTripBuyBurn(x, r2);
        else _roundTripSellBurnBuyBurn(x, r2);
    }

    function _buyIn(FuzzActor x, uint256 r) private {
        uint256 e = (hook.poolEth() * (1 + r % 300)) / 1000; // 0.1% to 30% of the pool's ETH
        x.swap(key, true, -int256(e + 1));
        t[BUYS]++;
    }

    function _buyOut(FuzzActor x, uint256 r) private {
        (,, uint256 a1,,) = hook.position();
        x.swap(key, true, int256((a1 * (1 + r % 300)) / 1000 + 1));
        t[BUYS]++;
    }

    function _sellIn(FuzzActor x, uint256 r) private {
        uint256 b = token.balanceOf(address(x));
        uint256 q = r % 5 == 0 ? b : (b * (1 + r % 1000)) / 1000;
        x.swap(key, false, -int256(q));
        t[SELLS]++;
    }

    function _sellOut(FuzzActor x, uint256 r) private {
        uint256 e = (hook.poolEth() * (1 + r % 300)) / 1000;
        x.swap(key, false, int256(e + 1));
        t[SELLS]++;
    }

    function _burn(FuzzActor x, uint256 r) private {
        uint256 b = token.balanceOf(address(x));
        uint256 q = r % 4 == 0 ? b : (b * (1 + r % 1000)) / 1000;
        if (!_priceAtLeastShare()) t[BURNS_BELOW_SHARE]++;
        (uint256 e0, uint256 s0, uint160 p0) = _snap();
        uint256 f = _burnPays(e0, s0, q);
        uint256 out = x.burnAt(address(hook), address(token), q);
        (uint256 e1, uint256 s1, uint160 p1) = _snap();
        t[BURNS]++;
        if (p1 != p0) t[BURN_MOVED_PRICE]++;
        if (out > f || f - out > 2) t[BAD_PAYOUT]++;
        if (out == f) t[BURN_EXACT]++;
        if (out <= f && f - out > t[BURN_MAX_SHORT]) t[BURN_MAX_SHORT] = f - out;
        if (e1 * s0 < e0 * s1) {
            t[SHARE_DOWN]++;
        } else {
            uint256 up = s0 == 0 ? 0 : e1 - FullMath.mulDiv(e0, s1, s0);
            if (up > t[BURN_MAX_SHARE_UP]) t[BURN_MAX_SHARE_UP] = up;
        }
    }

    function _outsideBurn(FuzzActor x, uint256 r, bool toDead) private {
        uint256 q = (token.balanceOf(address(x)) * (1 + r % 200)) / 1000;
        (uint256 e0, uint256 s0,) = _snap();
        if (toDead) {
            x.call(address(token), abi.encodeCall(IFuzzToken.transfer, (DEAD, q)));
            t[DEAD_SENDS]++;
        } else {
            x.call(address(token), abi.encodeCall(IFuzzToken.burn, (q)));
            t[OUTSIDE_BURNS]++;
        }
        (uint256 e1, uint256 s1,) = _snap();
        if (e1 * s0 < e0 * s1) t[SHARE_DOWN]++;
    }

    function _transfer(FuzzActor x, FuzzActor y, uint256 r) private {
        uint256 q = (token.balanceOf(address(x)) * (1 + r % 1000)) / 1000;
        (uint256 e0, uint256 s0,) = _snap();
        x.call(address(token), abi.encodeCall(IFuzzToken.transfer, (address(y), q)));
        (uint256 e1, uint256 s1,) = _snap();
        t[TRANSFERS]++;
        if (e1 != e0 || s1 != s0) t[SHARE_DOWN]++;
    }

    function _lpAdd(uint256 a, uint256 r) private {
        if (lpLiquidity[a] != 0) {
            _lpRemove(a);
            return;
        }
        (uint128 hl,,,,) = hook.position();
        uint128 liq = uint128((uint256(hl) * (1 + r % 500)) / 1000) + 1;
        int24 lower;
        int24 upper;
        if (r % 2 == 0) {
            (lower, upper) = (-887220, 887220);
        } else {
            (, int24 tick,,) = pm.getSlot0(hook.poolId());
            int24 c = (tick / 60) * 60;
            lower = c - int24(int256(60 * (1 + (r >> 16) % 200)));
            upper = c + int24(int256(60 * (1 + (r >> 32) % 200)));
            if (lower < -887220) lower = -887220;
            if (upper > 887220) upper = 887220;
        }
        (uint256 e0, uint256 s0,) = _snap();
        actors[a].modify(key, lower, upper, int256(uint256(liq)));
        (uint256 e1, uint256 s1,) = _snap();
        (lpLower[a], lpUpper[a], lpLiquidity[a]) = (lower, upper, liq);
        t[LP_ADDS]++;
        if (e1 != e0 || s1 != s0) t[LP_MOVED_SHARE]++;
    }

    function _lpRemove(uint256 a) private {
        if (lpLiquidity[a] == 0) return;
        (uint256 e0, uint256 s0,) = _snap();
        actors[a].modify(key, lpLower[a], lpUpper[a], -int256(uint256(lpLiquidity[a])));
        (uint256 e1, uint256 s1,) = _snap();
        lpLiquidity[a] = 0;
        t[LP_REMOVES]++;
        if (e1 != e0 || s1 != s0) t[LP_MOVED_SHARE]++;
    }

    /// Sell q then buy exactly q back, or buy then sell exactly what was bought: never gains.
    function _roundTripSwap(FuzzActor x, uint256 r) private {
        uint256 eth0 = address(x).balance;
        uint256 tok0 = token.balanceOf(address(x));
        if (r % 2 == 0) {
            uint256 q = (tok0 * (1 + r % 1000)) / 1000;
            x.swap(key, false, -int256(q));
            x.swap(key, true, int256(q));
        } else {
            uint256 e = (hook.poolEth() * (1 + r % 300)) / 1000 + 1;
            (, int256 got) = x.swap(key, true, -int256(e));
            x.swap(key, false, -got);
        }
        t[ROUND_TRIPS]++;
        t[SWAP_ROUND_TRIPS]++;
        if (address(x).balance > eth0 || token.balanceOf(address(x)) != tok0) t[ROUND_TRIP_GAINED]++;
    }

    /// Buy with ETH, then burn what was bought. Baseline: keep the ETH.
    function _roundTripBuyBurn(FuzzActor x, uint256 r) private {
        bool fair = _priceAtLeastShare();
        uint256 pool0 = hook.poolEth();
        uint256 eth0 = address(x).balance;
        uint256 e = (pool0 * (1 + r % 1000)) / 1000 + 1; // 0.1% to 100% of the pool's ETH
        (, int256 got) = x.swap(key, true, -int256(e));
        x.burnAt(address(hook), address(token), uint256(got));
        _roundTripResult(int256(address(x).balance) - int256(eth0), fair, pool0);
    }

    /// Holding h: sell q on Uniswap, burn the other h - q, buy q back, burn them too. Baseline: burn h at the start.
    function _roundTripSellBurnBuyBurn(FuzzActor x, uint256 r) private {
        uint256 h = (token.balanceOf(address(x)) * (1 + r % 1000)) / 1000;
        uint256 q = (h * (1 + (r >> 16) % 999)) / 1000;
        if (q == 0 || q >= h) return;
        bool fair = _priceAtLeastShare();
        (uint256 e0, uint256 s0,) = _snap();
        uint256 plain = _burnPays(e0, s0, h);
        uint256 eth0 = address(x).balance;
        x.swap(key, false, -int256(q));
        x.burnAt(address(hook), address(token), h - q);
        x.swap(key, true, int256(q));
        x.burnAt(address(hook), address(token), q);
        _roundTripResult(int256(address(x).balance) - int256(eth0) - int256(plain), fair, e0);
    }

    function _roundTripResult(int256 gain, bool fair, uint256 pool0) private {
        t[ROUND_TRIPS]++;
        if (fair) {
            t[ROUND_TRIPS_CHECKED]++;
            if (gain > 2) t[ROUND_TRIP_GAINED]++;
            if (gain > roundTripBest) roundTripBest = gain;
        } else {
            t[ROUND_TRIPS_BELOW_SHARE]++;
            if (gain > 0) t[BELOW_SHARE_GAINED]++;
            if (gain > 0 && pool0 != 0) {
                uint256 part = FullMath.mulDiv(uint256(gain), 1e18, pool0);
                if (part > t[BELOW_SHARE_GAIN_MAX]) t[BELOW_SHARE_GAIN_MAX] = part;
            }
        }
    }

    function _snap() private view returns (uint256 e, uint256 s, uint160 p) {
        e = hook.poolEth();
        s = hook.holders();
        (p,,,) = pm.getSlot0(hook.poolId());
    }

    /// What a burn of q pays, worked out here: the share E x q / S.
    function _burnPays(uint256 e, uint256 s, uint256 q) private pure returns (uint256) {
        return FullMath.mulDiv(e, q, s);
    }

    /// Whether the price (ETH per token) is at least the share (pool ETH / holders' tokens).
    function _priceAtLeastShare() private view returns (bool) {
        (uint256 e, uint256 s, uint160 p) = _snap();
        return s >= FullMath.mulDiv(FullMath.mulDiv(e, p, Q96), p, Q96);
    }

    function _rand() private returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng;
    }
}
