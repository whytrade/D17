"""Machine-checked proofs (z3) of D17BurnHook's invariants. See ../INVARIANTS.md for the statements in words.

Run:  pip install z3-solver   (checked with z3-solver 5.4.1.0)   then   python3 proofs/invariants.py

Every PROVE asserts the hypotheses and the negation of the goal and must come back unsat: no assignment of the
variables satisfies the hypotheses and breaks the goal. It also checks the hypotheses alone are satisfiable, so no proof
holds only because its hypotheses contradict each other. Every REFUTE must come back sat: z3 prints a concrete
assignment that satisfies the hypotheses and breaks the claim (a counterexample). Exit code 1 if any check fails.

Two models:
- Reals: the position as Uniswap's full range treated as unbounded (x * y = L^2, the full range's ends at ticks
  -887220 / 887220 change x * y by a factor within 1e-17 of 1 for any price a D17 pool can reach). Fees, ETH or tokens
  held by the hook, dead sends, donations and third-party liquidity are all included. Nonlinear real arithmetic is
  decidable, so an unsat here is a proof.
- Integers: the exact arithmetic of _burn (FullMath floor and ceil divisions, Uniswap's round-down amounts).
"""
import sys
from z3 import (And, Implies, Int, Ints, Not, Or, Q as Rational, Real, Reals, Solver, If, sat, unsat)

failed = []


def _check(hyps, goal):
    s = Solver()
    s.set("timeout", 120_000)
    s.add(*hyps)
    if goal is not None:
        s.add(Not(goal))
    return s, s.check()


def PROVE(name, hyps, goal):
    s, r = _check(hyps, goal)
    _, live = _check(hyps, None)  # the hypotheses can hold together, so the proof is not vacuous
    ok = r == unsat and live == sat
    why = "" if ok else (f"  [{r}] {s.model() if r == sat else ''}" if r != unsat else "  [the hypotheses contradict each other]")
    print(f"  {'PROVED ' if ok else 'FAILED '} {name}{why}")
    if not ok:
        failed.append(name)


def REFUTE(name, hyps, claim, show):
    s, r = _check(hyps, claim)
    ok = r == sat
    if ok:
        m = s.model()
        vals = ", ".join(f"{v}={m.eval(v, model_completion=True)}" for v in show)
        print(f"  REFUTED {name}\n          counterexample: {vals}")
    else:
        print(f"  FAILED  {name}  [{r}] (expected a counterexample)")
        failed.append(name)


def pos(*xs):
    return [x > 0 for x in xs]


def nonneg(*xs):
    return [x >= 0 for x in xs]


# ----------------------------------------------------------------------------------------------------------------------
print("Reals: the position, the share, the floor")
# x, y: the hook's position (ETH, tokens), x * y = L^2. f0, f1: its uncollected fees. b0, b1: ETH and tokens held by the
# hook. T: tokens not at the dead address. E = x + f0 + b0 (poolEth), S = T - y - f1 - b1 (holders).
x, y, L, f0, f1, b0, b1, T, a = Reals("x y L f0 f1 b0 b1 T a")
E = x + f0 + b0
S = T - y - f1 - b1
base = pos(x, y, L) + nonneg(f0, f1, b0, b1) + [x * y == L * L, S > 0]

# A burn of a (0 < a < S): pays E a / S, removes a / S of the position, burns the holder's a, the removed tokens, all
# token fees and all tokens the hook held; collected ETH fees and the removed ETH, less the payout, stay in the hook.
out, x2, y2, L2, T2 = Reals("out x2 y2 L2 T2")
burn = [a > 0, a < S, out * S == E * a, x2 * S == x * (S - a), y2 * S == y * (S - a), L2 * S == L * (S - a),
        T2 * S == (T - a - f1 - b1) * S - y * a]
E2 = x2 + (b0 + f0 + x - x2 - out)  # the hook's ETH after: old balance + fees + removed slice - payout
S2 = T2 - y2  # no fees or held tokens left after a burn

PROVE("R1  a burn leaves every other holder's tokens as they were: S' = S - a", base + burn, S2 == S - a)
PROVE("R2  a burn never changes the share: E'/S' = E/S", base + burn, E2 * S == E * S2)
PROVE("R3  a burn never moves the price: x'/y' = x/y", base + burn, x2 * y == x * y2)
PROVE("R4  the floor: E/S >= 4 (L/T)^2 in every state (fees, gifts and held balances only add)",
      base, E * T * T >= 4 * L * L * S)
PROVE("R5  a burn never lowers L/T (swaps, transfers and others' liquidity leave L and T alone; "
      "dead sends and outside burns only lower T)", base + burn + [T2 > 0], L2 * T >= L * T2)

L0, T0, bv = Reals("L0 T0 bv")
PROVE("R6  lifetime floor: from the open on, the share never falls below 4 (L0/T0)^2",
      pos(L, T, L0, T0) + [L * T0 >= L0 * T, bv * T * T >= 4 * L * L], bv * T0 * T0 >= 4 * L0 * L0)

# What holders who do nothing keep, whatever anyone else does. Start: no fees, holders' tokens S0 (everyone but the
# contract: holders who do nothing, players, other LPs), the contract's tokens y0 = T0 - S0, so its ETH is L0^2 / y0. End:
# any state reached from there; R5 chains give L1/T1 >= L0/T0 and R4 gives the share b1 >= 4 (L1/T1)^2.
L1, T1, S0, b1 = Reals("L1 T1 S0 b1")
PROVE("R7  whatever anyone does (trades, burns, others' liquidity), the share never falls below the starting share "
      "x 4PS/(P+S)^2 (P: the contract's tokens, S: everyone else's)",
      pos(L0, L1, S0, T1) + [T0 > S0, L1 * T0 >= L0 * T1, bv * (T0 - S0) * S0 == L0 * L0, b1 * T1 * T1 >= 4 * L1 * L1],
      b1 * T0 * T0 >= bv * 4 * (T0 - S0) * S0)

# An outsider alone. o: tokens of holders who do nothing. A player starts with a tokens (a >= 0) in a fee-less state and
# ends holding none, nobody else acts, so the end state has S = o. bvs, bve: the share at start and end.
o, Ts, Te, Ls, Le, bvs, bve, Es, Ee, w, w2 = Reals("o Ts Te Ls Le bvs bve Es Ee w w2")
game = pos(o, Ts, Te, Ls, Le) + [a >= 0, Te > o, Ts > o + a, Te <= Ts, Le * Ts >= Ls * Te,
                                  bvs * (Ts - o - a) * (o + a) == Ls * Ls,  # start: y = T - S, x = L^2 / y, no fees
                                  bve * (Te - o) * o >= Le * Le]  # end: y <= T - o, x >= L^2 / y, fees only add
PROVE("R8  an outsider (no tokens at start or end) cannot lower anyone's share when the contract holds no more tokens "
      "than the holders (the price at or above the share): buying to burn never pays there",
      game + [a == 0, Ts - o <= o], bve >= bvs)
# The same with another LP whose liquidity Ll stays in place (no fees): the contract holds Lh/q tokens, the LP Ll/q, the
# holders who do nothing o, and c sits elsewhere unmoved; the outsider holds none at start and end. Trades move q only;
# burns and dead sends give Lh1 <= Lh0, T1 <= T0, Lh1/T1 >= Lh0/T0.
Lh0, Lh1, Ll, c, q0, q1, T0b, T1b = Reals("Lh0 Lh1 Ll c q0 q1 T0b T1b")
PROVE("R8b R8 still holds with another LP in the pool that keeps its liquidity in place",
      pos(Lh0, Lh1, o, q0, q1) + nonneg(Ll, c) +
      [Lh1 <= Lh0, T1b <= T0b, Lh1 * T0b >= Lh0 * T1b, T1b - o - c > 0,
       Lh0 + Ll == q0 * (T0b - o - c), Lh1 + Ll == q1 * (T1b - o - c),
       2 * Lh0 <= q0 * T0b, q0 * T0b > Lh0, q1 * T1b > Lh1],  # P <= S at the start; S > 0
      Lh1 * q1 * q1 * (q0 * T0b - Lh0) >= Lh0 * q0 * q0 * (q1 * T1b - Lh1))  # share1 >= share0, share = L q^2 / (T q - L)
PROVE("R9  with nobody else active, what a player gains over a plain burn is exactly what the holders who do nothing "
      "lose: w' - w - a*bvs = o (bvs - bve)",
      [o > 0, a >= 0, Es == bvs * (o + a), Ee == bve * o, Es + w == Ee + w2],
      w2 - w - a * bvs == o * (bvs - bve))
REFUTE("R10 'nobody can take from holders by trading' fails when the contract holds more tokens than the holders: "
       "an outsider can lower the share (bound R7)",
       game + [a == 0, Ts - o > o, Le == Ls * Te / Ts], bve >= bvs, [o, Ts, Te, bvs, bve])
# R11. Another LP in the pool, 40/60 in reals with no fee: the contract holds 1 ETH and 60 tokens, an LP 0.5 ETH and 30
# tokens at the same price (a third of the liquidity), holders who do nothing 10 tokens. An outsider buys with D ETH,
# then burns all it got through the contract.
D, Y2, got, yh, pay = Reals("D Y2 got yh pay")
REFUTE("R11 'buying to burn takes at most (1 - 4PS/(P+S)^2) of the contract's ETH' fails with another LP in the pool: "
       "the buyer also takes from the LP (R7 still holds for the holders who do nothing)",
       [D > 0, Y2 * (Rational(3, 2) + D) == 135, got == 90 - Y2, yh == Y2 * 2 / 3,
        pay * (100 - yh) == (Rational(3, 2) + D) * 2 / 3 * got],
       pay - D <= 1 - Rational(4 * 60 * 40, 100 * 100), [D, got, pay, pay - D])

# ----------------------------------------------------------------------------------------------------------------------
print("Integers: Uniswap's rounding")
n, b, c, A, B, D = Ints("n b c A B D")
PROVE("U1  floor(floor(n/b)/c) = floor(n/(b c)): getAmount0Delta(round down) is one floor of L x K",
      [n >= 0, b > 0, c > 0], (n / b) / c == n / (b * c))
PROVE("U2  floor(A/D) + floor(B/D) is floor((A+B)/D) or one less: a slice and the rest lose at most 1 unit",
      [A >= 0, B >= 0, D > 0], And(A / D + B / D <= (A + B) / D, (A + B) / D <= A / D + B / D + 1))

# ----------------------------------------------------------------------------------------------------------------------
print("Integers: _burn's payout (the exact code path)")
e, s, am, sL, eL, owed, keep, bal, out_ = Ints("e s amount sLeft eLeft owed keep balance out")
A0, F, G, R0 = Ints("amount0 F slice0 left0")
# The ETH side, exactly as _burn reads it. amount0 = floor(K L), the position's ETH at the current price; F = its ETH fees
# plus the ETH the hook already held; slice0 = floor(K removed), what Uniswap pays for the removed slice; left0 =
# floor(K (L - removed)), what is left. e = amount0 + F; after take() the hook holds slice0 + F, and eLeft = left0 + that.
# U2: slice0 + left0 is amount0 or one less. removed = ceil(L amount / S) >= L amount / S, so slice0 >= floor(amount0
# amount / S). The token side, by U2 the same way: sLeft is S - amount, or one more (the token unit Uniswap keeps from a
# slice stays in the PoolManager and counts as a holder's). owed and keep: FullMath.mulDiv and mulDivRoundingUp.
burn_int = [s > 0, am >= 1, am <= s, A0 >= 0, F >= 0, G >= 0, R0 >= 0,
            e == A0 + F, bal == G + F, eL == R0 + bal,
            G + R0 >= A0 - 1, G + R0 <= A0, (G + 1) * s > A0 * am,
            sL >= s - am, sL <= s - am + 1, sL >= 0,
            owed * s <= e * am, e * am < (owed + 1) * s,
            keep * s >= e * sL, (keep - 1) * s < e * sL,
            # the last holder's burn removes the whole position (removed = L): nothing left, no rounding loss
            Implies(am == s, And(R0 == 0, G == A0, sL == 0))]
o1 = If(eL < keep + owed, If(eL > keep, eL - keep, 0), owed)
hyp = burn_int + [out_ == If(o1 > bal, bal, o1)]  # the code's last line: never more than the hook holds

PROVE("C1  the hook always holds what a burn owes: owed <= balance, so _burn's last clamp never changes the payout",
      burn_int, owed <= bal)
PROVE("B1  a burn never pays over the share: out <= floor(E x amount / S)", hyp, out_ <= owed)
PROVE("B2  when it pays anything, no other holder's share falls: (E' / S') >= E / S",
      hyp + [eL >= keep], (eL - out_) * s >= e * sL)
PROVE("B3  when it pays 0 because of rounding, the holders left are short at most 1 wei in total",
      hyp + [eL < keep], And(out_ == 0, e * sL - eL * s <= s))
PROVE("B4  it pays less than the share by less than E/S + 2 wei (E/S: the share of one token unit, in wei)",
      hyp, (owed - out_) * s < e + 2 * s)
PROVE("B5  with E <= S (ETH in wei no more than holders' token units: every D17 launch), at most 2 wei less",
      hyp + [e <= s], owed - out_ <= 2)
REFUTE("B6  the comment's 'up to 2 wei less' fails without E <= S", hyp + [e > s], owed - out_ <= 2,
       [e, s, am, eL, sL, owed, keep, out_])
REFUTE("B7  the comment's 'only a burn worth under 1 wei pays 0' fails: a burn owed 1 wei can pay 0, even with E <= S",
       hyp + [e <= s], Implies(out_ == 0, owed == 0), [e, s, am, eL, sL, owed, keep, out_])
p = Int("p")
PROVE("B8  the last holder empties the pool down to (p + 1) E / S + 1 wei, p = token units Uniswap holds outside "
      "every position (with p = 0: at most 1 wei)",
      hyp + [p >= 0, am == s - p, sL <= p + 1], (eL - out_) * s <= e * (p + 1) + s)

print()
if failed:
    print(f"{len(failed)} check(s) failed: {failed}")
    sys.exit(1)
print("all checks hold as stated")
