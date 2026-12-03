// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint128} from "@uniswap/v4-core/src/libraries/FixedPoint128.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

interface ID17BurnToken {
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function burn(uint256 amount) external;
}

interface IWETHWithdraw {
    function balanceOf(address account) external view returns (uint256);
    function withdraw(uint256 amount) external;
}

/// @title D17BurnHook
/// @notice One per launch. The launch's pool is a plain Uniswap V4 pool (native ETH / the token, 0.3% static fee,
/// tick spacing 60): Uniswap's own curve does every trade, and anyone can add or remove their own liquidity. This
/// contract owns one full-range position in that pool forever. The open puts in all the ETH and every token D17's
/// liquidity vault gave it, at the price those amounts make, as D17 puts its WETH and pool tokens into its V2 pair
/// today. From a set time after the open, chosen per launch (burnDelay), any holder can burn tokens for their share of
/// the pool's ETH:
///
///   holders' tokens  S = total supply - tokens at the dead address - the pool's tokens
///   the pool's ETH   E = the position's ETH at the current price + its uncollected ETH fees + ETH held here
///   the pool's tokens  = the position's tokens at the current price + its uncollected token fees + tokens held here
///   burn(amount) pays E x amount / S (rounded down), from openedAt + burnDelay on
///
/// Trading is never locked: only burns wait. With a delay above 0, no burn can run in the open's own transaction or
/// block. The contract sets no bounds on the delay (0 opens burns at once); D17's factory would set the allowed range.
///
/// A burn takes amount / S of the position with it and burns those tokens, so the price stays where it was and no other
/// holder's share falls. When every holder burns, the pool empties, but for the share of tokens nobody burns (another
/// LP's, Uniswap's protocol fees, locked ones). Uniswap rounds every amount down, so a burn can pay a little under
/// E x amount / S: under 2 wei plus E / S (one token unit's share, far under 1 wei at D17's scale), 0 if that leaves
/// nothing; and when it pays 0, the other holders can end at most 1 wei short in total. Token units Uniswap's rounding
/// keeps in its PoolManager still count as holders' tokens, so the pool empties to at most their share plus 1 wei.
/// Statements and machine-checked proofs: INVARIANTS.md.
///
/// Its address carries only Uniswap's before-initialize bit: no swap, liquidity, donate or return-delta bits, so
/// Uniswap never calls it during a trade. Uniswap skips a hook's own calls into the PoolManager, so the open is the
/// only way the pool can be created; anyone else naming this hook in a pool key is refused.
///
/// No owner, admin, fee, withdrawal, sweep or upgrade. Nothing moves unless someone acts.
contract D17BurnHook is IUnlockCallback {
    using StateLibrary for IPoolManager;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint24 public constant FEE = 3000; // 0.3%, static
    int24 public constant TICK_SPACING = 60;
    int24 public constant TICK_LOWER = -887220; // TickMath.minUsableTick(60)
    int24 public constant TICK_UPPER = 887220; // TickMath.maxUsableTick(60)

    uint8 private constant ACTION_OPEN = 1;
    uint8 private constant ACTION_BURN = 2;
    uint256 private constant LOCK_SLOT = 0x6c6f636b; // transient
    uint256 private constant Q96 = 1 << 96;

    IPoolManager public immutable poolManager;
    ID17BurnToken public immutable token;
    IWETHWithdraw public immutable weth;
    /// @notice The only address that can open the pool, once: D17's liquidity vault, which makes the V2 pair today.
    address public immutable vault;
    PoolId public immutable poolId;
    /// @notice Burns open this many seconds after the pool opens, set per launch at deployment. Trading does not wait.
    uint256 public immutable burnDelay;
    uint160 private immutable SQRT_LOWER = TickMath.getSqrtPriceAtTick(TICK_LOWER);
    uint160 private immutable SQRT_UPPER = TickMath.getSqrtPriceAtTick(TICK_UPPER);

    /// @notice When the pool opened (block timestamp). Zero until the open.
    uint256 public openedAt;

    event Opened(uint256 eth, uint256 tokens, uint128 liquidity, uint160 sqrtPriceX96);
    event Burned(address indexed holder, uint256 tokens, uint256 eth, uint128 liquidityRemoved, uint256 poolTokensBurned);

    error NotVault();
    error AlreadyOpened();
    error NotOpen();
    /// @notice Burns open at `time`: burnDelay after the pool opened.
    error BurnsOpenLater(uint256 time);
    error BadPrice();
    error NothingToOpen();
    error Reentered();
    error ZeroAmount();
    error MoreThanHolders();
    error BelowMinOut();
    error EthSendFailed();
    error TokenTransferFailed();
    error EthRefused();
    error NotPoolManager();
    error NotOwnUnlock();
    error PoolOpensOnlyThroughTheVault();

    constructor(IPoolManager poolManager_, address token_, address weth_, address vault_, uint256 burnDelay_) {
        Hooks.validateHookPermissions(
            IHooks(address(this)),
            Hooks.Permissions({
                beforeInitialize: true,
                afterInitialize: false,
                beforeAddLiquidity: false,
                afterAddLiquidity: false,
                beforeRemoveLiquidity: false,
                afterRemoveLiquidity: false,
                beforeSwap: false,
                afterSwap: false,
                beforeDonate: false,
                afterDonate: false,
                beforeSwapReturnDelta: false,
                afterSwapReturnDelta: false,
                afterAddLiquidityReturnDelta: false,
                afterRemoveLiquidityReturnDelta: false
            })
        );
        poolManager = poolManager_;
        token = ID17BurnToken(token_);
        weth = IWETHWithdraw(weth_);
        vault = vault_;
        burnDelay = burnDelay_;
        poolId = PoolId.wrap(keccak256(abi.encode(_key(token_))));
    }

    modifier nonReentrant() {
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(LOCK_SLOT)
        }
        if (locked != 0) revert Reentered();
        assembly ("memory-safe") {
            tstore(LOCK_SLOT, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(LOCK_SLOT, 0)
        }
    }

    /// @notice Takes ETH only from Uniswap's PoolManager (a burn's slice of the position, or anyone's take to this
    /// address) and WETH (the open's unwrap). ETH also comes with the open, or by force. All of it counts in E.
    receive() external payable {
        if (msg.sender != address(poolManager) && msg.sender != address(weth)) revert EthRefused();
    }

    // ------------------------------------------------------------------------------------------------------------
    // The open: the vault only, once
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Opens the pool with everything the vault gave this contract: the ETH sent, any WETH held (unwrapped)
    /// and every token held, all in one full-range position at the price those amounts make (ETH / tokens), as D17
    /// pairs its WETH and pool tokens in its V2 pair today. Nothing is burned or held back; the tiny remainder the
    /// position cannot take (the full range's ends, Uniswap's rounding) stays here and counts as the pool's. Before
    /// trading opens, the token must let this contract send its tokens into Uniswap's PoolManager (or the launch counts
    /// trading as open first). The open's transaction must leave no currency synced in the PoolManager (ETH is settled
    /// without a sync first); a stray sync reverts only that transaction. Records the time: burns open burnDelay later.
    function open() external payable nonReentrant {
        if (msg.sender != vault) revert NotVault();
        if (openedAt != 0) revert AlreadyOpened();

        uint256 w = weth.balanceOf(address(this));
        if (w != 0) weth.withdraw(w);
        uint256 e = address(this).balance;
        uint256 t = token.balanceOf(address(this));
        if (e == 0 || t == 0) revert NothingToOpen();
        openedAt = block.timestamp;

        uint160 sqrtPriceX96 = _sqrtPrice(e, t);
        poolManager.initialize(_key(address(token)), sqrtPriceX96); // Uniswap skips this hook's own beforeInitialize
        uint128 liquidity = abi.decode(poolManager.unlock(abi.encode(ACTION_OPEN, abi.encode(e, t))), (uint128));
        emit Opened(e, t, liquidity, sqrtPriceX96);
    }

    // ------------------------------------------------------------------------------------------------------------
    // The burn: any holder, from burnDelay after the open
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Burns `amount` of the caller's tokens (approve this contract first) and pays the caller
    /// E x amount / S in ETH, rounded down. Reverts before burnsOpenAt(), or if the payout is below `minOut`.
    function burn(uint256 amount, uint256 minOut) external nonReentrant returns (uint256 out) {
        if (openedAt == 0) revert NotOpen();
        if (block.timestamp - openedAt < burnDelay) revert BurnsOpenLater(burnsOpenAt());
        if (amount == 0) revert ZeroAmount();
        uint128 removed;
        uint256 poolTokensBurned;
        (out, removed, poolTokensBurned) = abi.decode(
            poolManager.unlock(abi.encode(ACTION_BURN, abi.encode(msg.sender, amount))), (uint256, uint128, uint256)
        );
        if (out < minOut) revert BelowMinOut();
        emit Burned(msg.sender, amount, out, removed, poolTokensBurned);
        if (out != 0) {
            (bool ok,) = msg.sender.call{value: out}("");
            if (!ok) revert EthSendFailed();
        }
    }

    // ------------------------------------------------------------------------------------------------------------
    // Uniswap's calls
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Uniswap calls this when anyone but this contract creates a pool naming it. The open creates the pool
    /// itself (Uniswap skips that call), so every other attempt is refused.
    function beforeInitialize(address, PoolKey calldata, uint160) external pure returns (bytes4) {
        revert PoolOpensOnlyThroughTheVault();
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(LOCK_SLOT)
        }
        if (locked == 0) revert NotOwnUnlock();
        (uint8 action, bytes memory inner) = abi.decode(data, (uint8, bytes));
        if (action == ACTION_OPEN) {
            (uint256 e, uint256 t) = abi.decode(inner, (uint256, uint256));
            return abi.encode(_addPosition(e, t));
        }
        (address holder, uint256 amount) = abi.decode(inner, (address, uint256));
        (uint256 out, uint128 removed, uint256 poolTokensBurned) = _burn(holder, amount);
        return abi.encode(out, removed, poolTokensBurned);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------------------------------------------------

    /// @notice The pool's ETH: the position's ETH at the current price, its uncollected ETH fees, and ETH held here.
    function poolEth() public view returns (uint256 e) {
        (e,) = _counts(_position());
    }

    /// @notice The pool's tokens: the position's tokens at the current price, its uncollected token fees, and tokens
    /// held here. Before the open, the allocation held here.
    function poolTokens() public view returns (uint256) {
        Position memory p = _position();
        return p.amount1 + p.fees1 + token.balanceOf(address(this));
    }

    /// @notice Holders' tokens: everything not at the dead address and not the pool's.
    function holders() public view returns (uint256 s) {
        (, s) = _counts(_position());
    }

    /// @notice Whether the pool has been opened.
    function opened() public view returns (bool) {
        return openedAt != 0;
    }

    /// @notice When burns open: openedAt + burnDelay (the largest time there is if that does not fit). Zero until the
    /// open.
    function burnsOpenAt() public view returns (uint256) {
        if (openedAt == 0) return 0;
        unchecked {
            uint256 t = openedAt + burnDelay;
            return t < openedAt ? type(uint256).max : t;
        }
    }

    /// @notice What a burn of `amount` pays now, or would once burns open: E x amount / S, rounded down (a burn may pay
    /// less, by under 2 wei plus E / S, when Uniswap's rounding would otherwise lower another holder's share).
    function quoteBurn(uint256 amount) external view returns (uint256) {
        (uint256 e, uint256 s) = _counts(_position());
        if (s == 0 || openedAt == 0) return 0;
        return FullMath.mulDiv(e, amount, s);
    }

    /// @notice The position's liquidity, its amounts at the current price and its uncollected fees.
    function position()
        external
        view
        returns (uint128 liquidity, uint256 amount0, uint256 amount1, uint256 fees0, uint256 fees1)
    {
        Position memory p = _position();
        return (p.liquidity, p.amount0, p.amount1, p.fees0, p.fees1);
    }

    function poolKey() external view returns (PoolKey memory) {
        return _key(address(token));
    }

    // ------------------------------------------------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------------------------------------------------

    struct Position {
        uint128 liquidity;
        uint160 sqrtPriceX96;
        int24 tick;
        uint256 amount0;
        uint256 amount1;
        uint256 fees0;
        uint256 fees1;
    }

    function _addPosition(uint256 e, uint256 t) private returns (uint128 liquidity) {
        PoolKey memory key = _key(address(token));
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(poolId);
        liquidity = LiquidityAmounts.getLiquidityForAmounts(sqrtPriceX96, SQRT_LOWER, SQRT_UPPER, e, t);
        (BalanceDelta d,) = poolManager.modifyLiquidity(
            key, ModifyLiquidityParams(TICK_LOWER, TICK_UPPER, int256(uint256(liquidity)), bytes32(0)), ""
        );
        uint256 pay0 = uint256(uint128(-d.amount0()));
        uint256 pay1 = uint256(uint128(-d.amount1()));
        if (pay0 != 0) poolManager.settle{value: pay0}();
        if (pay1 != 0) {
            poolManager.sync(key.currency1);
            if (!token.transfer(address(poolManager), pay1)) revert TokenTransferFailed();
            poolManager.settle();
        }
        // Whatever the position did not take stays here and counts as the pool's.
    }

    function _burn(address holder, uint256 amount)
        private
        returns (uint256 out, uint128 removed, uint256 poolTokensBurned)
    {
        Position memory p = _position();
        (uint256 e, uint256 s) = _counts(p);
        if (amount > s) revert MoreThanHolders();

        // The share, and amount / S of the position (rounded up) with all its uncollected fees. A rest worth less than
        // 1 wei at the current price goes too (its ETH is 0 and its tokens are the pool's either way, so no share
        // changes): when the last holder burns, the position empties even though Uniswap keeps a few token units.
        uint256 owed = FullMath.mulDiv(e, amount, s);
        removed = uint128(FullMath.mulDivRoundingUp(p.liquidity, amount, s));
        if (removed < p.liquidity) {
            (uint256 r0, uint256 r1) = _amounts(p.liquidity - removed, p.sqrtPriceX96, p.tick);
            if (r0 == 0 && FullMath.mulDiv(FullMath.mulDiv(r1, Q96, p.sqrtPriceX96), Q96, p.sqrtPriceX96) == 0) {
                removed = p.liquidity;
            }
        }
        if (removed != 0) {
            PoolKey memory key = _key(address(token));
            (BalanceDelta d,) = poolManager.modifyLiquidity(
                key, ModifyLiquidityParams(TICK_LOWER, TICK_UPPER, -int256(uint256(removed)), bytes32(0)), ""
            );
            uint256 got0 = uint256(uint128(d.amount0()));
            uint256 got1 = uint256(uint128(d.amount1()));
            if (got0 != 0) poolManager.take(key.currency0, address(this), got0);
            if (got1 != 0) poolManager.take(key.currency1, address(this), got1);
        }

        // Burn the holder's tokens and every token held here (the removed slice, token fees, dust).
        if (!token.transferFrom(holder, address(this), amount)) revert TokenTransferFailed();
        uint256 held = token.balanceOf(address(this));
        token.burn(held);
        poolTokensBurned = held - amount;

        // Pay the share, but never so much that Uniswap's rounding lowers anyone else's share: (E left) / (S left) stays
        // at least E / S, or at most 1 wei short in total when this pays 0. The hook always holds what is owed (C1).
        (uint256 left0, uint256 left1) = _amounts(p.liquidity - removed, p.sqrtPriceX96, p.tick);
        uint256 eLeft = left0 + address(this).balance;
        uint256 sLeft = token.totalSupply() - token.balanceOf(DEAD) - left1;
        uint256 keep = FullMath.mulDivRoundingUp(e, sLeft, s);
        out = eLeft > keep ? eLeft - keep : 0;
        if (out > owed) out = owed;
    }

    /// @dev E (the pool's ETH) and S (holders' tokens) for the position `p` as it is now.
    function _counts(Position memory p) private view returns (uint256 e, uint256 s) {
        e = p.amount0 + p.fees0 + address(this).balance;
        s = token.totalSupply() - token.balanceOf(DEAD) - (p.amount1 + p.fees1 + token.balanceOf(address(this)));
    }

    function _position() private view returns (Position memory p) {
        (p.sqrtPriceX96, p.tick,,) = poolManager.getSlot0(poolId);
        uint256 last0;
        uint256 last1;
        (p.liquidity, last0, last1) =
            poolManager.getPositionInfo(poolId, address(this), TICK_LOWER, TICK_UPPER, bytes32(0));
        if (p.liquidity == 0) return p;
        (uint256 inside0, uint256 inside1) = poolManager.getFeeGrowthInside(poolId, TICK_LOWER, TICK_UPPER);
        unchecked {
            p.fees0 = FullMath.mulDiv(inside0 - last0, p.liquidity, FixedPoint128.Q128);
            p.fees1 = FullMath.mulDiv(inside1 - last1, p.liquidity, FixedPoint128.Q128);
        }
        (p.amount0, p.amount1) = _amounts(p.liquidity, p.sqrtPriceX96, p.tick);
    }

    /// @dev What removing `liquidity` from the full-range position pays now, exactly as Uniswap's Pool library
    /// computes it (rounded down, the current tick deciding the side).
    function _amounts(uint128 liquidity, uint160 sqrtPriceX96, int24 tick)
        private
        view
        returns (uint256 amount0, uint256 amount1)
    {
        if (liquidity == 0) return (0, 0);
        if (tick < TICK_LOWER) {
            amount0 = SqrtPriceMath.getAmount0Delta(SQRT_LOWER, SQRT_UPPER, liquidity, false);
        } else if (tick < TICK_UPPER) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtPriceX96, SQRT_UPPER, liquidity, false);
            amount1 = SqrtPriceMath.getAmount1Delta(SQRT_LOWER, sqrtPriceX96, liquidity, false);
        } else {
            amount1 = SqrtPriceMath.getAmount1Delta(SQRT_LOWER, SQRT_UPPER, liquidity, false);
        }
    }

    function _key(address token_) private view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(token_),
            fee: FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(this))
        });
    }

    /// @dev Uniswap's sqrt price for `e` wei to `t` token units (currency1 over currency0), in Q96.
    function _sqrtPrice(uint256 e, uint256 t) private pure returns (uint160) {
        uint256 r = _sqrt(FullMath.mulDiv(t, 1 << 192, e));
        if (r <= TickMath.MIN_SQRT_PRICE || r >= TickMath.MAX_SQRT_PRICE) revert BadPrice();
        return uint160(r);
    }

    function _sqrt(uint256 a) private pure returns (uint256 z) {
        if (a == 0) return 0;
        z = a;
        uint256 y = (a >> 1) + 1;
        while (y < z) {
            z = y;
            y = (a / y + y) >> 1;
        }
    }
}
