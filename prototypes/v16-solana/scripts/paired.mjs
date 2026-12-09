// The paired launch on a Solana cluster: set up the test tokens and YOURSELF's pool, open launches, and run the
// whole flow end to end.
//
//   RPC=http://127.0.0.1:8899 node scripts/paired.mjs demo     every step on a local node, with checks
//   RPC=https://api.devnet.solana.com CLUSTER=devnet node scripts/paired.mjs setup
//   ... node scripts/paired.mjs seed                            three launches: live, launched, missed

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import anchor from '@coral-xyz/anchor'
import {
  ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js'
import {
  AuthorityType, TOKEN_PROGRAM_ID, createMint, getAccount, getAssociatedTokenAddressSync, getMint,
  getOrCreateAssociatedTokenAccount, mintTo, setAuthority,
} from '@solana/spl-token'
import {
  ActivationType, BaseFeeMode, CollectFeeMode, CpAmm, MAX_SQRT_PRICE, MIN_SQRT_PRICE, derivePoolAuthority,
  getBaseFeeParams,
} from '@meteora-ag/cp-amm-sdk'

const { AnchorProvider, BN, Program, Wallet } = anchor
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IDL = JSON.parse(fs.readFileSync(path.join(ROOT, 'client/idl.json'), 'utf8'))
const RPC = process.env.RPC || 'http://127.0.0.1:8899'
const CLUSTER = process.env.CLUSTER || 'local'
const OUT = path.join(ROOT, 'client', `${CLUSTER}.json`)
const AMM = new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG')

/* YOURSELF's mainnet pool, read Dec 9, 2026: 227,462,350.62 YOURSELF against 296.015 SOL at $60.47 */
const POOL_YOURSELF = 227_462_350_620_000_000n // 9 decimals
const POOL_USDC = 17_900_030_000n // 6 decimals

const conn = new Connection(RPC, 'confirmed')
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/solana/id.json'), 'utf8'))))
const provider = new AnchorProvider(conn, new Wallet(payer), { commitment: 'confirmed' })
const program = new Program(IDL, provider)
const PID = program.programId

const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds.map(s => (typeof s === 'string' ? Buffer.from(s) : s.toBuffer())), PID)[0]
const ata = (mint, owner) => getAssociatedTokenAddressSync(mint, owner, true)
const FAUCET = pda('faucet')
const launchOf = mint => pda('launch', mint)
const positionOf = (launch, owner) => pda('position', launch, owner)
const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const now = async () => (await conn.getBlockTime(await conn.getSlot())) ?? Math.floor(Date.now() / 1000)
const big = x => BigInt(x.toString())
const fmt = (x, d) => (Number(x) / 10 ** d).toLocaleString('en-US', { maximumFractionDigits: 2 })
const save = d => fs.writeFileSync(OUT, JSON.stringify(d, null, 2) + '\n')
const load = () => JSON.parse(fs.readFileSync(OUT, 'utf8'))
const key = s => new PublicKey(s)

/** Test USDC and test YOURSELF, YOURSELF's pool at mainnet depth with its 2% fee, then the faucet takes the mints. */
async function setup() {
  const yourself = await createMint(conn, payer, payer.publicKey, null, 9)
  const usdc = await createMint(conn, payer, payer.publicKey, null, 6)
  await mintTo(conn, payer, yourself, (await getOrCreateAssociatedTokenAccount(conn, payer, yourself, payer.publicKey)).address, payer, POOL_YOURSELF)
  await mintTo(conn, payer, usdc, (await getOrCreateAssociatedTokenAccount(conn, payer, usdc, payer.publicKey)).address, payer, POOL_USDC)

  const amm = new CpAmm(conn)
  const a = new BN(POOL_YOURSELF.toString())
  const b = new BN(POOL_USDC.toString())
  const prep = amm.preparePoolCreationParams({ tokenAAmount: a, tokenBAmount: b, minSqrtPrice: MIN_SQRT_PRICE, maxSqrtPrice: MAX_SQRT_PRICE, collectFeeMode: CollectFeeMode.OnlyB })
  const baseFee = getBaseFeeParams({ baseFeeMode: BaseFeeMode.FeeTimeSchedulerLinear, feeTimeSchedulerParam: { startingFeeBps: 200, endingFeeBps: 200, numberOfPeriod: 0, totalDuration: 0 } })
  const nft = Keypair.generate()
  const { tx, pool } = await amm.createCustomPool({
    payer: payer.publicKey, creator: payer.publicKey, positionNft: nft.publicKey,
    tokenAMint: yourself, tokenBMint: usdc, tokenAAmount: a, tokenBAmount: b,
    sqrtMinPrice: MIN_SQRT_PRICE, sqrtMaxPrice: MAX_SQRT_PRICE, liquidityDelta: prep.liquidityDelta, initSqrtPrice: prep.initSqrtPrice,
    poolFees: { baseFee, compoundingFeeBps: 0, padding: 0, dynamicFee: null },
    hasAlphaVault: false, activationType: ActivationType.Timestamp, collectFeeMode: CollectFeeMode.OnlyB, activationPoint: null,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID, isLockLiquidity: true,
  })
  tx.instructions.unshift(cu)
  await sendAndConfirmTransaction(conn, tx, [payer, nft])

  for (const mint of [yourself, usdc]) await setAuthority(conn, payer, mint, payer, AuthorityType.MintTokens, FAUCET)

  const st = await amm.fetchPoolState(pool)
  const d = {
    cluster: CLUSTER, rpc: RPC, program: PID.toBase58(), faucet: FAUCET.toBase58(),
    usdc: usdc.toBase58(), yourself: yourself.toBase58(),
    pool: pool.toBase58(), poolAuthority: derivePoolAuthority().toBase58(),
    vaultA: st.tokenAVault.toBase58(), vaultB: st.tokenBVault.toBase58(),
    mintA: st.tokenAMint.toBase58(), mintB: st.tokenBMint.toBase58(),
    eventAuthority: PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], AMM)[0].toBase58(),
    feeReceiver: Keypair.generate().publicKey.toBase58(), // D17's fee wallet (a fresh address on test clusters)
    launches: [],
  }
  save(d)
  console.log('set up', d)
  return d
}

async function faucet(user, mint, amount) {
  await program.methods.faucet(new BN(amount.toString()))
    .accountsPartial({ user: user.publicKey, faucet: FAUCET, mint, to: ata(mint, user.publicKey) })
    .signers([user]).rpc()
}

async function createLaunch(d, { symbol, name, seconds, minRaise, sale = 100_000_000n, creator = 10_000_000n }) {
  const mint = Keypair.generate()
  const launch = launchOf(mint.publicKey)
  const t = await now()
  const D6 = 1_000_000n
  await program.methods.createLaunch({
    start: new BN(t - 5), end: new BN(t + seconds),
    saleTokens: new BN((sale * D6).toString()), poolTokens: new BN((sale * D6).toString()), creatorTokens: new BN((creator * D6).toString()),
    minRaise: new BN((BigInt(minRaise) * D6).toString()),
    protocolBps: 50, treasuryBps: 200, refundBps: 100, swapFeeBps: 100,
    vestSeconds: new BN(30 * 86400), feeReceiver: key(d.feeReceiver),
  }).accountsPartial({
    creator: payer.publicKey, launch, tokenMint: mint.publicKey, quoteMint: key(d.usdc), baseMint: key(d.yourself), ammPool: key(d.pool),
    tokenVault: ata(mint.publicKey, launch), quoteVault: ata(key(d.usdc), launch), baseVault: ata(key(d.yourself), launch),
  }).signers([mint]).preInstructions([cu]).rpc()
  const l = { symbol, name, mint: mint.publicKey.toBase58(), launch: launch.toBase58() }
  d.launches.push(l)
  save(d)
  return l
}

async function commit(d, user, l, usdc) {
  const launch = key(l.launch)
  await program.methods.commit(new BN(usdc.toString()), new BN(1)).accountsPartial({
    user: user.publicKey, launch, position: positionOf(launch, user.publicKey),
    quoteMint: key(d.usdc), baseMint: key(d.yourself), userQuote: ata(key(d.usdc), user.publicKey),
    quoteVault: ata(key(d.usdc), launch), baseVault: ata(key(d.yourself), launch),
    ammPool: key(d.pool), ammPoolAuthority: key(d.poolAuthority), ammVaultA: key(d.vaultA), ammVaultB: key(d.vaultB),
    ammMintA: key(d.mintA), ammMintB: key(d.mintB), ammEventAuthority: key(d.eventAuthority), ammProgram: AMM,
  }).signers([user]).preInstructions([cu]).rpc()
}

const userAccounts = (d, user, l) => {
  const launch = key(l.launch)
  return {
    user: user.publicKey, launch, position: positionOf(launch, user.publicKey),
    tokenMint: key(l.mint), baseMint: key(d.yourself),
    tokenVault: ata(key(l.mint), launch), baseVault: ata(key(d.yourself), launch),
    userToken: ata(key(l.mint), user.publicKey), userBase: ata(key(d.yourself), user.publicKey),
  }
}

const refund = (d, user, l) => program.methods.refund().accountsPartial(userAccounts(d, user, l)).signers([user]).rpc()
const claim = (d, user, l) => program.methods.claim().accountsPartial(userAccounts(d, user, l)).signers([user]).rpc()
const burn = (d, user, l, amount) => program.methods.burn(new BN(amount.toString()), new BN(1)).accountsPartial(userAccounts(d, user, l)).signers([user]).rpc()
const swap = (d, user, l, amount, buy) => program.methods.swap(new BN(amount.toString()), new BN(1), buy).accountsPartial(userAccounts(d, user, l)).signers([user]).rpc()
const finalize = (d, l) => {
  const launch = key(l.launch)
  return program.methods.finalize().accountsPartial({
    payer: payer.publicKey, launch, tokenMint: key(l.mint), baseMint: key(d.yourself),
    tokenVault: ata(key(l.mint), launch), baseVault: ata(key(d.yourself), launch),
    feeReceiver: key(d.feeReceiver), feeBase: ata(key(d.yourself), key(d.feeReceiver)),
    creator: payer.publicKey, creatorBase: ata(key(d.yourself), payer.publicKey),
  }).preInstructions([cu]).rpc()
}

const bal = async a => { try { return (await getAccount(conn, a)).amount } catch { return 0n } }
const launchState = l => program.account.launch.fetch(key(l.launch))

async function fund(n, sol) {
  const users = Array.from({ length: n }, () => Keypair.generate())
  const tx = new Transaction()
  for (const u of users) tx.add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: u.publicKey, lamports: Math.round(sol * LAMPORTS_PER_SOL) }))
  await sendAndConfirmTransaction(conn, tx, [payer])
  return users
}

function check(cond, what) {
  if (!cond) throw new Error('check failed: ' + what)
  console.log('  ok', what)
}

/** Every instruction, with the numbers checked. */
async function demo() {
  const d = await setup()
  const usdc = key(d.usdc), yourself = key(d.yourself)
  const [a, b, c] = await fund(3, 2)
  for (const u of [a, b, c]) for (let i = 0; i < 3; i++) await faucet(u, usdc, 1_000_000_000n)
  check(await bal(ata(usdc, a.publicKey)) === 3_000_000_000n, 'the faucet gives 1,000 test USDC a call')

  const live = await createLaunch(d, { symbol: 'WREN', name: 'Wren', seconds: 25, minRaise: 1_000 })
  const missed = await createLaunch(d, { symbol: 'LARK', name: 'Lark', seconds: 25, minRaise: 100_000 })

  const amm = new CpAmm(conn)
  const before = await amm.fetchPoolState(key(d.pool))
  await commit(d, a, live, 1_000_000_000n)
  await commit(d, b, live, 1_500_000_000n)
  await commit(d, c, live, 500_000_000n)
  await commit(d, a, missed, 200_000_000n)
  const after = await amm.fetchPoolState(key(d.pool))
  check(after.sqrtPrice.gt(before.sqrtPrice), "each commit buys YOURSELF in YOURSELF's own pool, so its price goes up")

  let L = await launchState(live)
  const pc = await program.account.position.fetch(positionOf(key(live.launch), c.publicKey))
  console.log(`  WREN sale: ${fmt(big(L.usdcIn), 6)} USDC in, ${fmt(big(L.baseIn), 9)} YOURSELF bought`)
  await refund(d, c, live)
  const cBack = await bal(ata(yourself, c.publicKey))
  check(cBack === big(pc.base) - big(pc.base) / 100n, 'a refund during the sale pays back in YOURSELF, less 1%')

  const t = await now()
  const end = (await launchState(live)).end.toNumber()
  if (end > t) await sleep((end - t + 2) * 1000)
  while ((await now()) < end) await sleep(1000)

  await finalize(d, missed)
  check((await launchState(missed)).failed, 'LARK missed its minimum, so it is cancelled')
  const aBefore = await bal(ata(yourself, a.publicKey))
  const pm = await program.account.position.fetch(positionOf(key(missed.launch), a.publicKey))
  await refund(d, a, missed)
  check((await bal(ata(yourself, a.publicKey))) - aBefore === big(pm.base), 'the cancelled sale refunds all of it, in YOURSELF')

  L = await launchState(live)
  const baseIn = big(L.baseIn), costs = big(L.costs)
  await finalize(d, live)
  L = await launchState(live)
  const fee = baseIn * 50n / 10_000n, treasury = baseIn * 200n / 10_000n
  check(big(L.poolBase) === baseIn - fee - treasury + costs, 'the pool gets the YOURSELF less D17 0.5% and the creator 2%, plus refund costs')
  check(await bal(ata(yourself, key(d.feeReceiver))) >= fee, "D17's 0.5% is paid in YOURSELF")
  const sale = big(L.saleTokens)
  const openPrice = Number(L.poolBase) / Number(L.poolTokenReserve)
  const paidPrice = Number(baseIn) / Number(sale)
  console.log(`  pool opens: ${fmt(big(L.poolBase), 9)} YOURSELF and ${fmt(big(L.poolTokenReserve), 6)} WREN`)
  check(Math.abs(openPrice / paidPrice - 1) < 1e-6, 'the pool opens at the average price paid')

  await claim(d, a, live)
  await claim(d, b, live)
  const ta = await bal(ata(key(live.mint), a.publicKey)), tb = await bal(ata(key(live.mint), b.publicKey))
  check(ta * 3n === tb * 2n, 'everyone gets tokens at the same USDC price (1,000 USDC buys 2/3 of what 1,500 does)')

  const mint = await getMint(conn, key(live.mint))
  const outside = mint.supply - big(L.poolTokenReserve)
  const floorPer = Number(L.poolBase) / Number(outside)
  console.log(`  burn pays ${(floorPer / paidPrice * 100).toFixed(2)} YOURSELF per 100 paid (creator holds ${fmt(big(L.creatorTokens), 6)} WREN)`)
  const priceBefore = Number(L.poolBase) / Number(L.poolTokenReserve)
  const y0 = await bal(ata(yourself, a.publicKey))
  await burn(d, a, live, ta / 2n)
  const got = (await bal(ata(yourself, a.publicKey))) - y0
  check(got === big(L.poolBase) * (ta / 2n) / outside, 'a burn pays pool YOURSELF x amount / tokens outside the pool')
  L = await launchState(live)
  const priceAfter = Number(L.poolBase) / Number(L.poolTokenReserve)
  check(Math.abs(priceAfter / priceBefore - 1) < 1e-6, 'and the price does not move')

  const yb = await bal(ata(yourself, b.publicKey))
  await faucet(b, yourself, 1_000_000_000_000n)
  await swap(d, b, live, 1_000_000_000_000n, true)
  check((await bal(ata(key(live.mint), b.publicKey))) > tb, 'YOURSELF buys WREN in the new pool')
  await swap(d, b, live, tb / 10n, false)
  check((await bal(ata(yourself, b.publicKey))) > yb, 'and WREN sells for YOURSELF')

  console.log('\nall checks passed')
}

/** Devnet: three launches, so each stage can be seen: one open, one launched, one that missed. */
async function seed() {
  const d = load()
  const usdc = key(d.usdc)
  const buyers = await fund(3, 0.06)
  for (const u of buyers) for (let i = 0; i < 2; i++) await faucet(u, usdc, 1_000_000_000n)
  const launched = await createLaunch(d, { symbol: 'FINCH', name: 'Finch', seconds: 40, minRaise: 1_000 })
  const missed = await createLaunch(d, { symbol: 'LARK', name: 'Lark', seconds: 40, minRaise: 100_000 })
  await commit(d, buyers[0], launched, 1_200_000_000n)
  await commit(d, buyers[1], launched, 1_800_000_000n)
  await commit(d, buyers[2], missed, 500_000_000n)
  const end = (await launchState(launched)).end.toNumber()
  while ((await now()) < end + 1) await sleep(2000)
  await finalize(d, launched)
  await finalize(d, missed)
  await claim(d, buyers[0], launched)
  const live = await createLaunch(d, { symbol: 'WREN', name: 'Wren', seconds: 14 * 86400, minRaise: 1_000 })
  await commit(d, buyers[1], live, 150_000_000n)
  console.log('seeded', d.launches)
}

const cmd = process.argv[2]
const run = { setup, demo, seed }[cmd]
if (!run) { console.log('usage: node scripts/paired.mjs setup|seed|demo'); process.exit(1) }
run().catch(e => { console.error(e?.logs?.join('\n') ?? '', e); process.exit(1) })
