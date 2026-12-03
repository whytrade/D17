# Burn: prototype

**Today.** D17's pool is a full-range V2 pair locked forever. Sales never take its last ETH: in the example below, if every holder sells, the creator too, 47.44% of the pool's ETH stays (44.12% of the raise).

**The fix.** The pool is a normal Uniswap V4 pool (ETH and the token, 0.3% fee), opened exactly as D17 opens its V2 pair: all the ETH and every pool token, at the price they make. One contract per launch owns that full-range position. No owner, no fee taken, no withdrawal, no upgrade.

**The rule.**

- Any holder can burn tokens for their share of the pool's ETH: pool ETH × tokens burned ÷ holders' tokens. No cap.
- Burns open a set time after the pool opens, chosen per launch (the example uses 24 hours). The contract sets no bounds; D17's factory would bound it, as it bounds the defection fee (1% to 25%). Trading never waits.

A burn takes its slice of the position and burns those tokens: the price stays put, nobody else's share falls, and when every holder burns, the pool empties (but for the share of tokens nobody burns, such as another LP's).

## The 83% example

D17's default split: 45% sold, 45% for the pool, 5% creator, 5% dead. Everyone paid the same. The pool opens with 93% of the raise, price 93% of the price paid. Holders hold 50%, so each token's share is 0.93 × 45 ÷ 50 = **83.70%** of the price paid.

| Once burns open: ten groups of 4.5%, then the creator's 5% | As D17 opens today (price 93%) | D17 opens at the price paid (price 100%) |
|---|---|---|
| **Everyone burns** (five random orders too) | 83.70% each, first or last. Left: 1 wei | 83.70% each. Left: 1 wei |
| **Everyone sells on Uniswap** (today's way) | 84.31% for the first group, down to 24.47% for the tenth; the creator 22.03%. Left: 47.44% of the pool's ETH | 90.05% down to 24.49%; the creator 21.96%. Left: 45.64% |
| **Each uses whichever pays more** | The first group sells 2.43M and burns the rest: 85.91%. Everyone after burns: 83.48%. The pool empties | The first group sells 4.01M: 90.14%. Then 83.06% each. The pool empties |
| Buy with 1% of the pool's ETH, then burn | 88.94% back | 82.77% back |

If buyers lift the price 4 times (a buy of 100.30% of the pool's ETH): the share is 115.62%, a sale of 4.5M gets 309.22%. If everyone then burns: 115.62% each, the buyer 61.98% of what it paid, 1 wei left.

## Caveats

These are about the burn only.

**1. If the price sits below the share, someone can buy cheap and burn.**

- Measured bound: 3.95% of the pool's ETH at 40/60 (price 62%, share 93%): $39,520 on a $1M pool. None at the default split: buying and burning loses at every size, right after burns open, after buying in the wait, and after a push up.
- Proved bound ([INVARIANTS.md](INVARIANTS.md), R7 to R9): whatever anyone does, holders who do nothing keep at least the share × 4PS / (P + S)² (P: the contract's tokens, S: everyone else's). With no other liquidity in the pool, that is the most buying to burn can take: 1 − 4PS / (P + S)² of the pool's ETH, 4% at 40/60 and 36% at 20/80, and nothing when P ≤ S. The measured figures are this bound less the fee.
- Another LP in the pool can lose more on top. At 40/60 with an LP holding a fifth of the liquidity, a buy and burn took 4.94% of the contract's ETH, over the 4% bound. The share fell 3.95%, inside it; the LP paid the difference.
- The bound grows with how far below the share the pool opens: 35.93% at 20/80.
- The wait does not remove it. Buying at the open and burning once burns open takes 3.95%. So does a buy and burn in one transaction the moment they open, with nobody buying first, as a flash loan would. With a delay of 0, whoever opens the pool takes the same 3.95% in the open's own transaction.
- After the take, holders burn for 89.32% instead of 93%, and the pool empties. The price is then at the share, and buying to burn loses (at best 99.99% back).
- Pool fees barely change it: 3.84% at a 1% fee, 3.52% at 3% (worked out, not run).
- A holder can also collect it by buying with its own burn's ETH and burning again, never more than one buy and burn takes (3.95% of the pool's ETH at 40/60); a tenth of a group took 3.90% repeating it 10 times. At the D17 default each repeat pays less than the last.

**2. Selling below the share gives the difference to whoever buys and burns.**

- 45/45/5/5: after group 1 sells down to the share, group 2 sells all 4.5M for 75.96% against 83.48% by burning. A buy and burn then takes 94.33% of what it gave up. Everyone else's burn stays at 83.48% or above.
- After groups 2 to 6 sell, it takes 99.23%. At 40/60, right after burns open, a sale of 4M at 57.96% against 93.00%: the buyer takes 94.44% of what the sale gave up plus the 3.95%.
- The site's sell flow should offer the burn whenever it pays more.

## Where it plugs into D17

What D17 hands over does not change. Not built here:

- **Deploying the contract.** Its address's last 14 bits must be 0x2000 (before-initialize only). The vault deploys it with CREATE2 when it opens the pool, so it never takes the contract's address from its caller: the salt, mined against the vault's address (`scripts/mine-salt.mjs`), is an argument to `createOfficialPool`, and a wrong one fails Uniswap's address check in the constructor (tested). The other route: D17's launch factory deploys it the same way once the vault exists, and gives the vault its address once.
- **The burn delay.** A constructor argument, so part of the address. It is part of the launch config and its rules hash, like the defection fee, so a Locker checks it before committing. D17's factory would check it is in its range.
- **D17's liquidity vault.** Where it makes the V2 pair today, in one transaction: it deploys the contract, marks the pool created (trading counts as open), sends the contract the pool's WETH and tokens, and opens the pool. It needs Uniswap's PoolManager address and the contract's creation code: 12,732 bytes, which brings D17's vault factory (it holds the vault's code) to about 23,510 of the 24,576 bytes a contract may hold. The contract needs a cancun build (transient storage); D17 builds with 0.8.24 for shanghai. Under 0.8.24 for cancun the creation code is 13,784 bytes, which brings the factory to about 24,560: at the limit, too close to rely on. Without the convenience views `position`, `poolKey` and `opened` it is 13,575 bytes (about 24,350).
- **D17's launch contract.** Its pool-created mark refuses a zero LP amount. Either the vault works out the position's liquidity first, or that check goes.
- **D17's token.** No change if trading counts as open first. Kept in D17's order, the token refuses the open (tested). The other route lets two moves through before trading opens: the vault to the contract, and the contract into Uniswap's PoolManager.
- **Reading the pool.** D17's site and indexers take the contract's address only from D17's own record, never from a pool key or a link (anyone can deploy a copy for the same token), and the pool from its pool key. The token's V2-pair lookup would name a stranger's pair, or none.
- **The site.** It shows when burns open (burnsOpenAt), quotes burns (quoteBurn) and offers the burn in the sell flow when it pays more.

Rounds, refunds, settlement, lockers, creator tokens and vesting stay as they are.

## What was tested (178 checks, all pass)

1. **The example:** once burns open, every burn paid exactly as worked out from the chain and never moved the price. Everyone burning, whichever pays more, and the run to 4 times all empty the pool.
2. **Burns open on time:** at 24 hours, burns are refused at the open, in a buy-and-burn transaction and one second before (BurnsOpenLater), and pay 83.70% at exactly open + 86,400 s and a week later. A buy and its sale during the wait go through exactly as quoted. A delay of 0 burns in the open's own transaction. A delay of 7 days is refused a day after the open and one second before the week, and pays at the week. A delay of 2^256 − 1 does not overflow: burns stay refused, trading works. Each delay gives its own mined address.
3. **Normal operation:** 24 swaps matched a hookless pool to the wei: 16 while burns wait (8 at the open, 8 after a run to 4 times) and 8 once burns open. Another LP gets back to the wei what it gets on a hookless pool where an LP withdraws the same liquidity.
4. **Routing:** Uniswap calls the contract only at pool creation; uniroute's check for unvetted hooks, rebuilt from its code, admits the pool. Read from its code, not run: requests that skip hooks never use it, and the router finds it through its pool snapshot, not at once.
5. **Burns:** 17 of 33 odd-sized burns paid the share to the wei, the rest 1 wei less. Fees lift the share from 83.70% to 83.94%, and a burn collects them. Burns worth under 1 wei pay 0; 5,524 of 5,991 such sizes leave the pool 1 wei short.
6. **Gaming:** selling part, burning the rest and buying back loses (−0.29% to −2.66% right after burns open). So do sandwiching a burn, moving the price around one's own burn, burning outside the contract, and a stranger trying 12 paths. Re-entering from a payout is refused, and the views read inside a payout match what they read after it. Two groups' gifts to the dead address lift the share to 102.07%; a buy and burn then takes 1.13% of what the gifts were worth. Forced ETH of 20% of the pool's ETH lifts the share from 83.70% to 100.44% at the same price; a buy and burn then takes 0.69% of it.
7. **Selling and buying back, then burning:** never beats a straight burn (−0.07% to −0.52%, 45/45/5/5 and 40/60).
8. **If people leave:** after 90% of every holding burns, the pool holds 10.00% of its ETH at the same price; the rest keep 83.70%.
9. **Opening:** all the ETH and every token handed over go in, nothing burned (price 93%, 100%, 62%, 23.25%). Only D17's liquidity vault opens, once; a stranger creating the pool first is refused. A salt that misses the hook bits is refused in the constructor. D17's token as it is refuses the open; either change above lets it through.
10. **Buying to burn:** at the default split it loses at every size, right after burns open (at best 89.72% back) and after a push up. At 40/60 and 20/80 it takes the bound above, then loses. If holders burn before anyone buys, each gets 93.00% and the pool empties. Burning, buying with that ETH and burning again, 10 rounds, never beats a plain burn at the default split, nor one buy and burn at 40/60.
11. **Random actions:** 30,000 actions in 100 pools, 25 of them opened with more pool tokens than holders' tokens, each after the wait.
    - 4,306 burns: none paid over the share or moved the price, and none lowered anyone else's share.
    - No round trip that started with the price at or above the share gained (4,202 checked).
    - Every pool emptied when every holder burned: no liquidity, at most 1 wei.
12. **An outsider alone:** 800 runs where the price is at or above the share: none gained. At 40/60 and 20/80 right after burns open, the best of 200 random runs took 3.93% and 35.92%, never more than the best single buy and burn.
13. **Powers:** only the open (D17's liquidity vault, once), a burn and Uniswap's own callback change anything. 10,041 bytes, with no DELEGATECALL, CALLCODE, SELFDESTRUCT, CREATE or CREATE2.
14. **Gas** (local build of Uniswap's PoolManager): a swap costs 228 more than on a hookless pool. The open costs 346,456, a burn 171,363, the last one 165,644, deploying the contract 2,268,674.
15. **Invariants** ([INVARIANTS.md](INVARIANTS.md), proved with z3 in `proofs/invariants.py`), on chain:
    - The two comments z3 refuted, reproduced: with 929 wei of pool ETH per token unit a burn pays 931 wei under its share (the comment said at most 2); with 0.558 wei per unit a burn owed 1 wei pays 0. Neither can happen at D17's scale, where the first needs over 1 ETH of pool ETH per whole token. Comments corrected.
    - The lifetime floor: 150 random buys (up to 1.5 times the pool's ETH), sales, burns, dead sends, outside burns and another LP's moves never took the share below 4 (L₀ / T₀)², 83.47% of the price paid at the default split. Everyone then burns: no liquidity, 1 wei left.
    - With no other liquidity, the best buy and burn at 45/45/5/5, 40/60 and 20/80 stays inside the proved bound (−0.001%, 3.952%, 35.928% against 0, 4%, 36%).
    - With another LP holding a fifth of the liquidity at 40/60, it takes 4.94% of the contract's ETH, over the bound, as z3 found (R11). The share falls 3.95%, inside what holders who do nothing are proved to keep. README corrected.
    - The cap at the contract's balance in a burn never changed a payout (proved, and true in all 6,680 burns the suite works out), so it is removed.

## How to run

```
npm install
npm test    # about 3 minutes; prints every table and writes results.json
pip install z3-solver && python3 proofs/invariants.py    # the proofs, a few seconds
```

- The contract is `contracts/D17BurnHook.sol`; the checks are `test/burn-hook.mjs`; `scripts/mine-salt.mjs` mines the address (pass the vault's address and the init code hash, which includes the burn delay).
- `ONLY=example,normal,routing,burns,gaming,leave,open,fuzz,powers,gas,lock,heavy,loop,invariants` runs some sections. `FUZZ_LIVES`, `FUZZ_STEPS` and `LONE_RUNS` set the size of the random runs.
- `charts/` holds the charts. `node charts/read_launches.mjs` reads every D17 mainnet launch from chain into `charts/launches.json`, and `python charts/make_charts.py` draws them.
