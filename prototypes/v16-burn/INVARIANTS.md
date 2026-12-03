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
- **S**, holders' tokens (`holders`): every token not at the dead address and not the contract's. Other LPs' tokens in the pool count here.
- **P**, the contract's tokens (`poolTokens`): its position's tokens at the current price, its uncollected token fees, and tokens it holds. **T = P + S**: every token not at the dead address.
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

In integers, R5 has two exceptions, both harmless. A burn rounds the liquidity it removes up, so L / T can fall by a rounding hair (the walk above includes it). And a burn that would leave a position worth under 1 wei takes all of it, setting L to 0 while T > 0. Once L is 0 nothing can lower the share: nobody can add to the contract's position, and nothing leaves the dead address.

**What anyone can take** (reals)

| | Statement |
|---|---|
| R7 | Whatever anyone does (trades of any size, burns, other people's liquidity), the share never falls below the starting share × 4PS / (P + S)², counted from a state with no uncollected fees or held balances, such as the open. So holders who do nothing keep at least that. |
| R8 | Someone who starts and ends with no tokens cannot lower the share at all when the contract holds no more tokens than the holders do (the price at or above the share). Proved with no other liquidity (fees included), and with another LP whose liquidity stays in place (R8b, no fees). |
| R9 | With nobody else active, what someone gains over a plain burn is exactly what the holders who do nothing lose. |

So with the contract's position the only liquidity and nobody else trading, the most buying to burn can take is (1 − 4PS / (P + S)²) of the pool's ETH:

| Split at the open | Bound (proved, no fee) | Best buy and burn on chain (0.3% fee) |
|---|---|---|
| 45/45/5/5 | 0 (R8) | −0.0010% (a loss) |
| 40/60 | 4.0000% | 3.9520% |
| 20/80 | 36.0000% | 35.9278% |

The measured figures in the README (3.95%, 35.93%) are this bound less the fee. The same bound caps what a holder who sells part and burns the rest ("whichever pays more") can take from the others: at 45/45/5/5, at most 0.28% of their value.

Anyone else active changes what a buyer can take, not what the holders who do nothing keep. With another LP in the pool, the buyer also takes from the LP (R11): at 40/60, with an LP holding a fifth of the liquidity, the best buy and burn took 4.94% of the contract's ETH on chain. The share fell 3.95%, inside R7; the LP paid the difference. Likewise, a holder selling below the share hands the difference to whoever buys and burns (README, caveat 2).

**Rounding** (integers, the exact code)

| | Statement |
|---|---|
| U1, U2 | Uniswap's round-down amounts are one floor of L × K, so a removed slice and the rest lose at most 1 unit between them, on each side. |
| C1 | The contract always holds what a burn owes. The cap at its balance in `_burn` never changed a payout, so it is removed. On chain: all 6,579 burns worked out in the suite. |
| B1 | A burn never pays over E × amount / S. |
| B2 | When it pays anything, no other holder's share falls. |
| B3 | When it pays 0, the other holders end at most 1 wei short in total. |
| B4 | It pays under E × amount / S by less than E / S + 2 wei. |
| B5 | With E ≤ S, by at most 2 wei. |
| B8 | When every holder burns, the pool empties to at most (p + 1) × E / S + 1 wei, where p is the token units Uniswap's rounding keeps in its PoolManager. They count as holders' tokens, but nobody holds them. |

E ≤ S means the pool holds no more wei than holders hold token units: under 1 ETH of pool ETH per whole token. Every D17 launch has 100M tokens, so breaking it would take tens of millions of ETH in one pool. On chain, the random walk above left p = 115 units, all in the PoolManager, and 1 wei.

**When the pool empties.** B8 and "when every holder burns, the pool empties" count every token not in the contract or at the dead address as a holder's. Tokens nobody burns keep their share of the ETH in the contract for good:

- another LP's tokens and token fees, until the LP withdraws and burns them;
- Uniswap's protocol fees in the token (if Uniswap turns them on);
- ERC-6909 claims on the PoolManager, including any minted to the contract, which it cannot redeem;
- tokens sent to the PoolManager outside a settle, and its rounding dust (p above);
- locked or vesting tokens, and tokens sent to burn addresses other than 0x…dEaD.

## Refuted

| | Claim | Counterexample |
|---|---|---|
| B6 | The contract's comment: "a burn may pay up to 2 wei less". | False when E > S. On chain: a pool with 929 wei of ETH per token unit, a 15-unit burn owed 13,936 wei and was paid 13,005 (931 under, inside B4). Unreachable at D17's scale (B5). Comment corrected. |
| B7 | "Only a burn worth under 1 wei pays 0." | A burn owed 1 wei can pay 0, even with E ≤ S. On chain: 0.558 wei per token unit, a 2-unit burn owed 1 wei, paid 0. Comment corrected. |
| R10 | "Nobody can take from holders by trading." | False when the pool opens with more tokens than holders hold (price below the share). R7 gives the exact most, the reason for the opening-price rule: open at or above the share. |
| R11 | "Buying to burn takes at most 1 − 4PS / (P + S)² of the pool's ETH" (the README said so). | False with another LP in the pool: the buyer also takes from the LP. z3: at 40/60 in reals, with an LP holding a third of the liquidity, buying with half the contract's ETH and burning gains 1/22 of it (4.55%, over 4%). The best buy, 0.3 of it, gains 6%: 1% from the holders who do nothing (4% of their value, R7's bound exactly) and 5% from the LP. On chain, an LP with a fifth: 4.94% taken, and the share fell 3.95%, inside R7. README corrected. |

## Assumptions

- **The token** is a plain ERC-20: transfers move exact amounts (no fee on transfer, no rebasing), `burn` lowers `totalSupply`, and nothing takes tokens from the dead address. D17's token does all of this.
- **Full range as unbounded.** The position's range ends at ticks ±887,220, which scales ETH × tokens by (1 − √(p / p_max))(1 − √(p_min / p)). At the opening price of every D17 mainnet launch so far, that is within 1 part in 10¹⁴ of 1.
- **Real numbers for R1–R11.** On chain, every burn pays to the wei what the integer statements (B1–B8) allow, so the real-number statements hold to within those wei.
- **The open's transaction** leaves no currency synced in the PoolManager. The contract settles ETH without a `sync` first, so a token left synced earlier in the same transaction makes the open revert. Only whoever builds that transaction can cause it, and it reverts only that transaction.
- **Views are spot values.** Anyone can move `poolEth`, `holders` and `quoteBurn` within a transaction, so they are no price oracle. `quoteBurn` does not check amount ≤ S; `burn` does.
- **Nothing is swept.** WETH arriving after the open, ERC-6909 claims and other ERC-20s sent to the contract stay there, uncounted.
