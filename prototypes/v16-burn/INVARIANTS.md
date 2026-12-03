# Burn: invariants

What the burn contract (`contracts/D17BurnHook.sol`) promises, stated exactly, each with a proof or a counterexample.

- **Proofs.** `proofs/invariants.py` checks every statement with z3. The economic ones are polynomial inequalities over the reals, which z3 decides completely: "proved" means no state of any size breaks them. The rounding ones are integer statements about `_burn`'s exact arithmetic.
- **On chain.** Section 3n of `npm test` (`ONLY=invariants npm test` alone) runs every counterexample and the main bounds on the contract and Uniswap V4.

```
pip install z3-solver
python3 proofs/invariants.py     # a few seconds; exit code 1 if any check fails
```

## Notation

- **E**, the pool's ETH (`poolEth`): the position's ETH at the current price, its uncollected ETH fees, and ETH the contract holds.
- **S**, holders' tokens (`holders`): every token not at the dead address and not the pool's.
- **P**, the pool's tokens (`poolTokens`). **T = P + S**: every token not at the dead address.
- **L**, the position's liquidity. On a full-range position, its ETH × its tokens = L².
- **The share**, E / S: what a burn pays per token.

## Proved

**The share and the price** (reals, every state: fees, gifts, tokens sent to the contract, other people's liquidity in the same pool)

| | Statement |
|---|---|
| R1 | A burn of a tokens leaves every other holder's tokens as they were: S' = S − a. |
| R2 | A burn never changes the share: E' / S' = E / S. |
| R3 | A burn never moves the price. |

**The floor**

| | Statement |
|---|---|
| R4 | In every state, the share is at least 4 (L / T)². |
| R5 | A burn never lowers L / T. Trades, transfers and other people's liquidity leave L and T alone; sends to the dead address and burns outside the contract only lower T. |
| R6 | So from the open on, the share never falls below **4 (L₀ / T₀)²**, fixed at the open. |

At the open, 4 (L₀ / T₀)² is the opening share × 4PS / (P + S)². At D17's default split (P = 45, S = 50) that is 99.72% of the opening share: **83.47% of the price paid instead of 83.70%**, whatever happens afterwards. Buys lift the share and sales can take that back, but never below this. On chain, 150 random buys (up to 1.5 times the pool's ETH), sales, burns, dead sends, outside burns and another LP's moves never came closer than 6.4% above it.

**What anyone can take** (reals)

| | Statement |
|---|---|
| R7 | Whatever someone does (trades of any size, burns, adding or removing liquidity), if they end holding none of the token, the holders who do nothing keep at least the starting share × 4PS / (P + S)². |
| R8 | Someone who starts and ends with no tokens cannot lower the share at all when the pool holds no more tokens than the holders do (the price at or above the share). |
| R9 | What anyone gains over a plain burn is exactly what the holders who do nothing lose. |

So the most buying to burn can ever take is (1 − 4PS / (P + S)²) of the pool's ETH:

| Split at the open | Bound (proved, no fee) | Best buy and burn on chain (0.3% fee) |
|---|---|---|
| 45/45/5/5 | 0 (R8) | −0.0010% (a loss) |
| 40/60 | 4.0000% | 3.9520% |
| 20/80 | 36.0000% | 35.9278% |

The measured figures in the README (3.95%, 35.93%) are this bound less the fee. The same bound caps a holder who sells part and burns the rest ("whichever pays more"): at 45/45/5/5 they can take at most 0.28% of the other holders' value.

**Rounding** (integers, the exact code)

| | Statement |
|---|---|
| U1, U2 | Uniswap's round-down amounts are one floor of L × K, so a removed slice and the rest lose at most 1 unit between them, on each side. |
| C1 | The contract always holds what a burn owes. The cap at its balance in `_burn` never changed a payout, so it is removed. On chain: all 6,094 burns worked out in the suite. |
| B1 | A burn never pays over E × amount / S. |
| B2 | When it pays anything, no other holder's share falls. |
| B3 | When it pays 0, the other holders end at most 1 wei short in total. |
| B4 | It pays under E × amount / S by less than E / S + 2 wei. |
| B5 | With E ≤ S, by at most 2 wei. |
| B8 | When every holder burns, the pool empties to at most (p + 1) × E / S + 1 wei, where p is the token units Uniswap's rounding keeps in its PoolManager. They count as holders' tokens, but nobody holds them. |

E ≤ S means the pool holds no more wei than holders hold token units: under 1 ETH of pool ETH per whole token. Every D17 launch has 100M tokens, so breaking it would take tens of millions of ETH in one pool. On chain, the random walk above left p = 115 units, all in the PoolManager, and 1 wei.

## Refuted

| | Claim | Counterexample |
|---|---|---|
| B6 | The contract's comment: "a burn may pay up to 2 wei less". | False when E > S. On chain: a pool with 929 wei of ETH per token unit, a 15-unit burn owed 13,936 wei and was paid 13,005 (931 under, inside B4). Unreachable at D17's scale (B5). Comment corrected. |
| B7 | "Only a burn worth under 1 wei pays 0." | A burn owed 1 wei can pay 0, even with E ≤ S. On chain: 0.558 wei per token unit, a 2-unit burn owed 1 wei, paid 0. Comment corrected. |
| R10 | "Nobody can take from holders by trading." | False when the pool opens with more tokens than holders hold (price below the share). R7 gives the exact most, the reason for the opening-price rule: open at or above the share. |

## Assumptions

- **The token** is a plain ERC-20: transfers move exact amounts (no fee on transfer, no rebasing), `burn` lowers `totalSupply`, and nothing takes tokens from the dead address. D17's token does all of this.
- **Full range as unbounded.** The position's range ends at ticks ±887,220, which scales ETH × tokens by (1 − √(p / p_max))(1 − √(p_min / p)). At the opening price of every D17 mainnet launch so far, that is within 1 part in 10¹⁴ of 1.
- **Real numbers for R1–R10.** On chain, every burn pays to the wei what the integer statements (B1–B8) allow, so the real-number statements hold to within those wei.
