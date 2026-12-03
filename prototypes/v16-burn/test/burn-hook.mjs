// V16 burn prototype: end-to-end checks on a local Hardhat chain (Hardhat 3, EDR, osaka rules), on real Uniswap V4
// (PoolManager, V4Router, V4Quoter, Uniswap's own test routers). Run with `npm test` in this folder. Prints one table
// per check and writes results.json.
// Optional: FUZZ_LIVES / FUZZ_STEPS (defaults 100 x 300),
// ONLY=example,normal,routing,burns,gaming,leave,open,fuzz,powers,gas,lock,heavy,loop,invariants (runs some sections, writes no
// results.json). Burns open a set time after the pool opens, chosen per launch (the hook's burnDelay); the example
// uses 24 hours. Every launch skips that time (evm_increaseTime) unless a test says otherwise.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { network } from "hardhat";
import { HOOK_FLAGS, hookInitCodeHash, mineSalt } from "../scripts/mine-salt.mjs";

const t0 = Date.now();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const art = (p) => JSON.parse(readFileSync(path.join(root, "artifacts", p), "utf8"));
const A = {
  hook: art("contracts/D17BurnHook.sol/D17BurnHook.json"),
  token: art("contracts/test/MockD17Token.sol/MockD17Token.json"),
  launch: art("contracts/test/MockLaunch.sol/MockLaunch.json"),
  weth: art("contracts/test/MockWETH.sol/MockWETH.json"),
  c2: art("contracts/test/Create2Deployer.sol/Create2Deployer.json"),
  probe: art("contracts/test/Probe.sol/Probe.json"),
  reenterer: art("contracts/test/Probe.sol/Reenterer.json"),
  fuzz: art("contracts/test/BurnFuzz.sol/BurnFuzz.json"),
  actor: art("contracts/test/BurnFuzz.sol/FuzzActor.json"),
  v4router: art("contracts/test/TestV4Router.sol/TestV4Router.json"),
  quoter: art("@uniswap/v4-periphery/src/lens/V4Quoter.sol/V4Quoter.json"),
  pm: art("@uniswap/v4-core/src/PoolManager.sol/PoolManager.json"),
  liq: art("@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol/PoolModifyLiquidityTest.json"),
  hooksTest: art("@uniswap/v4-core/src/test/HooksTest.sol/HooksTest.json")
};
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const want = (name) => !ONLY || ONLY.includes(name);
const FUZZ_LIVES = Number(process.env.FUZZ_LIVES || 100);
const FUZZ_STEPS = Number(process.env.FUZZ_STEPS || 300);
const FUZZ_CHUNK = 20;
const TX_GAS = 16_000_000; // under the 16,777,216 cap per transaction (EIP-7825)

// ---------- the example launch: D17's default split, everyone paid the same ----------
const E18 = 10n ** 18n;
const M = 1_000_000n * E18; // a million tokens
const DEAD = "0x000000000000000000000000000000000000dEaD";
const SOLD = 45n * M; // 45% of a 100M supply, sold
const POOL = 45n * M; // 45% for the pool
const CREATOR = 5n * M; // 5% creator tokens
const DEAD_TOKENS = 5n * M; // 5% to the dead address
const P = 2n * 10n ** 11n; // what everyone paid per whole token, in wei (0.0000002 ETH): the raise is 9 ETH
const PAID_GIVE = (POOL * 93n) / 100n; // what D17 would hand over to open at the price paid: 41.85M (it burns 3.15M itself)
const Q96 = 2n ** 96n;
const MIN_SQRT = 4295128739n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970342n;
const TL = -887220;
const TU = 887220;
const SQRT_TL = 4306310044n; // TickMath.getSqrtPriceAtTick(-887220); checked against the hook's own amounts below
const SQRT_TU = 1457652066949847389969617340386294118487833376468n; // TickMath.getSqrtPriceAtTick(887220)
const DAY = 86400n; // the example's burn delay: burns open 24 hours after the pool opens (set per launch)
const HEAVY = { sold: 40n * M, alloc: 60n * M, creator: 0n, dead: 0n }; // 40% sold, 60% for the pool
const HEAVIER = { sold: 20n * M, alloc: 80n * M, creator: 0n, dead: 0n }; // 20% sold, 80% for the pool

// ---------- chain ----------
const conn = await network.connect();
const provider = new ethers.BrowserProvider(conn.provider, undefined, { cacheTimeout: -1 });
provider.pollingInterval = 20;
const addrs = await provider.send("eth_accounts", []);
const signers = await Promise.all(addrs.slice(0, 20).map((a) => provider.getSigner(a)));
for (const s of signers) await provider.send("hardhat_setBalance", [s.address, ethers.toQuantity(10n ** 24n)]);
const [deployer, creatorEOA, buyer, stranger, other, ...rest] = signers;
const groups = rest.slice(0, 10); // ten groups of buyers, 4.5M tokens each
const [outsider, attacker, fresh, lpEOA, spare] = rest.slice(10);
const coder = ethers.AbiCoder.defaultAbiCoder();
const hookIface = new ethers.Interface(A.hook.abi);
const pmIface = new ethers.Interface(A.pm.abi);
const libIface = new ethers.Interface([
  "error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)",
  "error V4TooMuchRequested(uint256 maxAmountInRequested, uint256 amountRequested)",
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
  "error HookAddressNotValid(address hooks)",
  "error SwapAmountCannotBeZero()",
  "error PoolAlreadyInitialized()",
  "error PoolNotInitialized()",
  "error CurrencyNotSettled()",
  "error AlreadyUnlocked()",
  "error ManagerLocked()",
  "error CannotUpdateEmptyPosition()",
  "error SafeCastOverflow()"
]);
const swapTopic = pmIface.getEvent("Swap").topicHash;

// ---------- reporting ----------
const checks = [];
const results = { setup: {}, tests: {} };
const check = (test, name, ok, detail = "") => checks.push({ test, name, ok: !!ok, detail: String(detail) });
function table(title, rows) {
  console.log(`\n${title}`);
  if (!rows.length) return;
  const cols = Object.keys(rows[0]);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  const line = (cells) => "  " + cells.map((c, i) => String(c ?? "").padEnd(w[i])).join("  ");
  console.log(line(cols));
  console.log(line(w.map((n) => "-".repeat(n))));
  for (const r of rows) console.log(line(cols.map((c) => r[c])));
}
const ratio = (a, b) => (b === 0n ? 0 : Number((a * 10n ** 18n) / b) / 1e18);
const pct = (x, d = 2) => (100 * x).toFixed(d) + "%";
const eth = (wei, d = 4) => Number(ethers.formatEther(wei)).toFixed(d);
const mtok = (q, d = 2) => (Number(q / 10n ** 12n) / 1e12).toFixed(d) + "M";
const ceilDiv = (a, b) => (a + b - 1n) / b;
const absn = (x) => (x < 0n ? -x : x);
const jstr = (v) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x), 2);
/// % of what was paid for `tokens` at the price everyone paid
const ofPaid = (wei, tokens, paid = P) => ratio(wei * E18, tokens * paid);
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(arr, seed) {
  const r = mulberry32(seed);
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}
function revertName(error) {
  const seen = new Set();
  const stack = [error];
  const decode = (v) => {
    for (const i of [hookIface, pmIface, libIface]) {
      try {
        const e = i.parseError(v);
        if (!e) continue;
        if (e.name === "WrappedError") return decode(e.args[2]);
        if (e.name === "Error") return e.args[0];
        if (e.name === "Panic") return `Panic(0x${e.args[0].toString(16)})`;
        return e.name;
      } catch {}
    }
    try { const [msg] = coder.decode(["string"], "0x" + v.slice(10)); if (v.startsWith("0x08c379a0")) return msg; } catch {}
    return v.slice(0, 10);
  };
  while (stack.length) {
    const e = stack.pop();
    if (!e || typeof e !== "object" || seen.has(e)) continue;
    seen.add(e);
    for (const v of [e.data, e.revert?.data]) if (typeof v === "string" && v.startsWith("0x") && v.length >= 10) return decode(v);
    if (e.revert?.name) return e.revert.name === "Error" ? e.revert.args?.[0] : e.revert.name;
    for (const k of ["error", "info", "cause", "payload", "data"]) stack.push(e[k]);
  }
  const m = /reverted with (?:custom error|reason string) '([^'(]+)/.exec(String(error?.message));
  if (m) return m[1];
  const msg = String(error?.shortMessage || error?.message || error);
  return /revert/i.test(msg) ? "no reason given" : msg.slice(0, 120);
}
const tx = async (p) => (await p).wait();
async function reverts(fn) {
  try { await tx(fn()); return null; } catch (e) { return revertName(e); }
}
/// The raw revert data in an error, if any.
function revertData(error) {
  const seen = new Set();
  const stack = [error];
  while (stack.length) {
    const e = stack.pop();
    if (!e || typeof e !== "object" || seen.has(e)) continue;
    seen.add(e);
    for (const v of [e.data, e.revert?.data]) if (typeof v === "string" && v.startsWith("0x") && v.length >= 10) return v;
    for (const k of ["error", "info", "cause", "payload", "data"]) stack.push(e[k]);
  }
  return null;
}
/// Like reverts, with the hook error's arguments: null if it went through, else { name, args }.
async function refusal(fn) {
  try { await tx(fn()); return null; } catch (e) {
    let args = null;
    try { args = hookIface.parseError(revertData(e))?.args ?? null; } catch {}
    return { name: revertName(e), args };
  }
}

// ---------- time ----------
const latestTime = async () => BigInt((await provider.getBlock("latest")).timestamp);
/// Moves the chain's clock to at least `t` with evm_increaseTime (and a block), however far blocks have run ahead of the
/// wall clock.
async function timeTo(t) {
  for (let k = 0; k < 10; k++) {
    const now = await latestTime();
    if (now >= t) return now;
    await provider.send("evm_increaseTime", [Number(t - now)]);
    await provider.send("evm_mine", []);
  }
  throw new Error(`the clock did not reach ${t}`);
}
/// Skips the time between the open and the first burn (the launch's burn delay).
const skipLock = (L) => timeTo(L.openedAt + L.delay);
/// The next block's time, exactly (for the seconds either side of the moment burns open).
const nextBlockAt = (t) => provider.send("evm_setNextBlockTimestamp", [Number(t)]);
async function deploy(artifact, signer, ...args) {
  const f = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
}
function eventsOf(rc, contract, name) {
  const out = [];
  for (const log of rc.logs) {
    if (log.address.toLowerCase() !== String(contract.target).toLowerCase()) continue;
    try { const ev = contract.interface.parseLog(log); if (ev?.name === name) out.push(ev.args); } catch {}
  }
  return out;
}
const eventOf = (rc, contract, name) => eventsOf(rc, contract, name)[0] ?? null;
async function within(fn) {
  const id = await provider.send("evm_snapshot", []);
  try { return await fn(); } finally { await provider.send("evm_revert", [id]); }
}

// ---------- Uniswap ----------
const weth = await deploy(A.weth, deployer);
const PM = await deploy(A.pm, deployer, deployer.address);
const V4R = await deploy(A.v4router, deployer, PM.target);
const QUOTER = await deploy(A.quoter, deployer, PM.target);
const PROBE = await deploy(A.probe, deployer, PM.target);
const LIQ = await deploy(A.liq, deployer, PM.target);
const HT = await deploy(A.hooksTest, deployer);
const C2 = await deploy(A.c2, deployer);
await provider.send("hardhat_setBalance", [PROBE.target, ethers.toQuantity(10n ** 24n)]);
const liqModify = (key, lower, upper, delta, salt, opts = {}) =>
  LIQ["modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"](key, [lower, upper, delta, salt], "0x", opts);
const saltTries = [];

/// Deploys a hook for `token` and `vault` (the address that opens the pool: D17's liquidity vault), with burns opening
/// `delay` seconds after the open, at a mined address: CREATE2 from the test's deployer, salt mined in JS from the init
/// code hash (creation code + constructor arguments, the delay among them).
async function deployHook(token, vault, delay = DAY) {
  const initCodeHash = hookInitCodeHash(A.hook.bytecode, PM.target, token, weth.target, vault, delay);
  const start = BigInt(ethers.keccak256(coder.encode(["address", "address"], [token, vault]))); // the same salts every run
  const m = mineSalt({ deployer: C2.target, initCodeHash, start });
  saltTries.push(m.tries);
  const initCode = ethers.concat([A.hook.bytecode, coder.encode(["address", "address", "address", "address", "uint256"], [PM.target, token, weth.target, vault, delay])]);
  const rc = await tx(C2.deploy(m.salt, initCode));
  return { hook: new ethers.Contract(m.address, A.hook.abi, deployer), gas: rc.gasUsed, tries: m.tries, salt: m.salt };
}
const poolIdOf = (key) => ethers.keccak256(coder.encode(["address", "address", "uint24", "int24", "address"], key));

/// A D17-style launch: the token and its gate, the launch (here also the vault: the address that opens the pool), the
/// hook, dead tokens, ten groups of sold tokens and the creator's tokens, the pool's WETH (93% of the raise plus
/// `extraWeth`) and the pool's tokens: the launch hands the hook `give` of its `alloc` (all of it unless said) and burns
/// the rest itself. Then the open, in D17's order (the pool, then trading counted open), with the token's pre-open
/// exception pointed at the hook's send into Uniswap's PoolManager. Burns open `delay` seconds after the open (24 hours
/// unless said). Then (unless `skipLock` is false) the clock moves on past that time.
async function newLaunch({ sold = SOLD, alloc = POOL, give = null, creator = CREATOR, dead = DEAD_TOKENS, paid = P, extraWeth = 0n, open = true, viaEth = false, skipLock: skip = true, delay = DAY } = {}) {
  const token = await deploy(A.token, deployer);
  const launch = await deploy(A.launch, deployer);
  await tx(token.configureTradingGate(launch.target));
  const { hook, gas: deployGas, tries } = await deployHook(token.target, launch.target, delay);
  await tx(launch.setHook(hook.target));
  await tx(token.configurePoolException(hook.target, PM.target));
  const handed = give ?? alloc;
  await tx(token.mint(launch.target, sold + creator + alloc));
  if (dead) await tx(token.mint(DEAD, dead));
  await tx(token.closeMinting());
  await tx(launch.exec(token.target, token.interface.encodeFunctionData("transfer", [hook.target, handed])));
  if (alloc > handed) await tx(launch.exec(token.target, token.interface.encodeFunctionData("burn", [alloc - handed])));
  const per = sold / 10n;
  for (const g of groups) await tx(launch.exec(token.target, token.interface.encodeFunctionData("transfer", [g.address, per])));
  if (creator) await tx(launch.exec(token.target, token.interface.encodeFunctionData("transfer", [creatorEOA.address, creator])));
  const raise = (sold * paid) / E18;
  const W = (raise * 93n) / 100n + extraWeth;
  if (!viaEth) {
    await tx(weth.deposit({ value: W }));
    await tx(weth.transfer(hook.target, W));
  }
  const L = { token, launch, hook, raise, W, paid, per, sold, alloc, give: handed, d17Burned: alloc - handed, creator, dead, deployGas, tries, viaEth, skip, delay, approved: new Set() };
  L.key = [ethers.ZeroAddress, token.target, 3000, 60, hook.target];
  L.poolId = poolIdOf(L.key);
  if (open) await openLaunch(L);
  return L;
}
async function openLaunch(L) {
  L.supplyBeforeOpen = await L.token.totalSupply();
  const rc = await tx(L.launch.openPool({ value: L.viaEth ? L.W : 0n })); // the hook opens the pool, then the launch counts trading as open
  L.openGas = rc.gasUsed;
  L.opened = eventOf(rc, L.hook, "Opened");
  L.openedAt = await L.hook.openedAt();
  L.openBlockTime = BigInt((await provider.getBlock(rc.blockNumber)).timestamp);
  if (L.skip) await skipLock(L);
  L.start = await st(L);
}
async function approve(L, who, spender) {
  if ((await L.token.allowance(who.address, spender.target)) < 1n << 255n) await tx(L.token.connect(who).approve(spender.target, ethers.MaxUint256));
}

// ---------- Uniswap's math, in JS ----------
function amount0(sqrtA, sqrtB, liq) { // SqrtPriceMath.getAmount0Delta(.., roundUp = false)
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return ((liq << 96n) * (sqrtB - sqrtA)) / sqrtB / sqrtA;
}
const amount1 = (sqrtA, sqrtB, liq) => (liq * (sqrtB > sqrtA ? sqrtB - sqrtA : sqrtA - sqrtB)) / Q96; // getAmount1Delta(.., false)
/// What removing `liq` from the full-range position pays at the price, as Uniswap's Pool library does.
function amounts(liq, sqrt, tick) {
  if (liq === 0n) return [0n, 0n];
  if (tick < TL) return [amount0(SQRT_TL, SQRT_TU, liq), 0n];
  if (tick < TU) return [amount0(sqrt, SQRT_TU, liq), amount1(SQRT_TL, sqrt, liq)];
  return [0n, amount1(SQRT_TL, SQRT_TU, liq)];
}
const poolStateSlot = (id) => BigInt(ethers.keccak256(coder.encode(["bytes32", "uint256"], [id, 6n])));
async function slot0Of(id) {
  const base = poolStateSlot(id);
  const [raw, liqRaw] = await Promise.all([PM["extsload(bytes32)"](ethers.toBeHex(base, 32)), PM["extsload(bytes32)"](ethers.toBeHex(base + 3n, 32))]);
  const v = BigInt(raw);
  let tick = Number((v >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  return { sqrt: v & ((1n << 160n) - 1n), tick, lpFee: Number((v >> 208n) & 0xffffffn), protocolFee: Number((v >> 184n) & 0xffffffn), liquidity: BigInt(liqRaw) & ((1n << 128n) - 1n) };
}
async function positionLiquidity(id, owner, lower, upper, salt) {
  const key = ethers.solidityPackedKeccak256(["address", "int24", "int24", "bytes32"], [owner, lower, upper, salt]);
  const slot = BigInt(ethers.keccak256(coder.encode(["bytes32", "uint256"], [key, poolStateSlot(id) + 6n])));
  return BigInt(await PM["extsload(bytes32)"](ethers.toBeHex(slot, 32))) & ((1n << 128n) - 1n);
}
/// The hook's position and the counts a burn uses, read straight from the chain.
async function st(L) {
  const [pos, e, s, pt, ethHeld, tokHeld, ts, dead, slot] = await Promise.all([
    L.hook.position(), L.hook.poolEth(), L.hook.holders(), L.hook.poolTokens(), provider.getBalance(L.hook.target),
    L.token.balanceOf(L.hook.target), L.token.totalSupply(), L.token.balanceOf(DEAD), slot0Of(L.poolId)
  ]);
  const o = { liq: pos[0], a0: pos[1], a1: pos[2], f0: pos[3], f1: pos[4], e, s, pt, ethHeld, tokHeld, ts, dead, sqrt: slot.sqrt, tick: slot.tick, lpFee: slot.lpFee, poolLiquidity: slot.liquidity };
  o.price = ratio(Q96 * Q96, o.sqrt * o.sqrt); // ETH per token
  o.share = ratio(o.e, o.s); // the pool's ETH per holders' token
  o.value = o.share; // what a burn pays per token
  return o;
}
/// The burn, worked out in JS from the chain's state: E, S, what it pays (the share), the liquidity taken out, and the
/// cap that keeps every other holder's share from falling.
const c1 = { n: 0, broken: [] };
function expectBurn(pre, q) {
  const e = pre.a0 + pre.f0 + pre.ethHeld;
  const s = pre.ts - pre.dead - (pre.a1 + pre.f1 + pre.tokHeld);
  const owed = (e * q) / s;
  let removed = ceilDiv(pre.liq * q, s);
  if (removed < pre.liq) { // a rest worth less than 1 wei at the price goes too
    const [x0, x1] = amounts(pre.liq - removed, pre.sqrt, pre.tick);
    if (x0 === 0n && (((x1 * Q96) / pre.sqrt) * Q96) / pre.sqrt === 0n) removed = pre.liq;
  }
  const [r0, r1] = amounts(removed, pre.sqrt, pre.tick);
  const [l0, l1] = amounts(pre.liq - removed, pre.sqrt, pre.tick);
  const bal = pre.ethHeld + pre.f0 + r0;
  const eLeft = l0 + bal;
  const sLeft = pre.ts - q - (pre.tokHeld + pre.f1 + r1) - pre.dead - l1;
  const keep = ceilDiv(e * sLeft, s);
  let out = eLeft > keep ? eLeft - keep : 0n;
  if (out > owed) out = owed;
  c1.n++; if (owed > bal) c1.broken.push(q); // C1: the hook always holds what a burn owes
  return { e, s, owed, out, removed, r0, r1, poolTokensBurned: pre.tokHeld + pre.f1 + r1, eAfter: eLeft - out, sAfter: sLeft };
}

// ---------- swaps through Uniswap's V4Router and quotes from V4Quoter ----------
/// V4Router actions for one swap: SWAP_EXACT_IN_SINGLE (0x06) or SWAP_EXACT_OUT_SINGLE (0x08), then SETTLE_ALL (0x0c,
/// pay at most) and TAKE_ALL (0x0f, receive at least), as the Universal Router sends them.
function v4Data(key, zeroForOne, exactIn, amount, limit) {
  const swapParams = coder.encode(["tuple(tuple(address,address,uint24,int24,address),bool,uint128,uint128,bytes)"], [[key, zeroForOne, amount, limit, "0x"]]);
  const [cin, cout] = zeroForOne ? [key[0], key[1]] : [key[1], key[0]];
  return coder.encode(["bytes", "bytes[]"], [exactIn ? "0x060c0f" : "0x080c0f",
    [swapParams, coder.encode(["address", "uint256"], [cin, exactIn ? amount : limit]), coder.encode(["address", "uint256"], [cout, exactIn ? limit : amount])]]);
}
function swapEventOf(rc, poolId) {
  for (const log of rc.logs) {
    if (log.address.toLowerCase() !== String(PM.target).toLowerCase() || log.topics[0] !== swapTopic || log.topics[1] !== poolId) continue;
    const ev = pmIface.parseLog(log).args;
    return { amount0: ev.amount0, amount1: ev.amount1, sqrt: ev.sqrtPriceX96, liquidity: ev.liquidity, tick: Number(ev.tick), fee: Number(ev.fee) };
  }
  return null;
}
/// One swap through V4Router on pool `X` ({key, token, poolId}): the trader's ETH (net of gas) and token changes.
async function uni(X, who, zeroForOne, exactIn, amount, limit, value = 0n) {
  if (!zeroForOne) await approve(X, who, V4R);
  const [e0, t0] = await Promise.all([provider.getBalance(who.address), X.token.balanceOf(who.address)]);
  const rc = await tx(V4R.connect(who).executeActions(v4Data(X.key, zeroForOne, exactIn, amount, limit), { value }));
  const [e1, t1] = await Promise.all([provider.getBalance(who.address), X.token.balanceOf(who.address)]);
  return { eth: e1 - e0 + rc.fee, tokens: t1 - t0, gas: rc.gasUsed, sw: swapEventOf(rc, X.poolId), rc };
}
async function quote(X, zeroForOne, exactIn, amount) {
  try {
    const [v, gas] = await (exactIn ? QUOTER.quoteExactInputSingle : QUOTER.quoteExactOutputSingle).staticCall([X.key, zeroForOne, amount, "0x"]);
    return { ok: true, v, gas };
  } catch (e) {
    return { ok: false, err: revertName(e), v: 0n };
  }
}
const buyIn = (X, who, x) => uni(X, who, true, true, x, 0n, x);
async function buyOut(X, who, q) { const qt = await quote(X, true, false, q); return uni(X, who, true, false, q, qt.v, qt.v); }
const sellIn = (X, who, q) => uni(X, who, false, true, q, 0n);
async function sellOut(X, who, e) { const qt = await quote(X, false, false, e); return uni(X, who, false, false, e, qt.v); }
/// A burn through the hook: what the holder got (net of gas), the JS expectation, the state before and after.
async function burnH(L, who, q, minOut = 0n, overrides = {}) {
  await approve(L, who, L.hook);
  const pre = await st(L);
  const x = expectBurn(pre, q);
  const b0 = await provider.getBalance(who.address);
  const rc = await tx(L.hook.connect(who).burn(q, minOut, overrides));
  const b1 = await provider.getBalance(who.address);
  const post = await st(L);
  const ev = eventOf(rc, L.hook, "Burned");
  if (process.env.DEBUG_BURN && b1 - b0 + rc.fee !== x.out) console.log("DEBUG", jstr({ pre, x, ev: { removed: ev.liquidityRemoved, burned: ev.poolTokensBurned, eth: ev.eth }, post }));
  return { got: b1 - b0 + rc.fee, x, pre, post, gas: rc.gasUsed, ev, rc };
}
/// A burn leaves the price where it was and nobody else's share lower: E_after / S_after >= E_before / S_before.
/// Returns the wei all other holders together gained from rounding (never negative when it holds).
const othersUp = (r) => (r.post.s === 0n ? r.post.e : r.post.e - (r.pre.e * r.post.s) / r.pre.s);
const othersNotDown = (r) => r.post.e * r.pre.s >= r.pre.e * r.post.s;

/// A hookless pool (hooks = address(0)) at `sqrt` with `liq` of full-range liquidity, on a fresh token with the same
/// code, trading open: the reference for "a normal Uniswap pool".
async function refPool(sqrt, liq, holdersOfTokens = []) {
  const token = await deploy(A.token, deployer);
  const launch = await deploy(A.launch, deployer);
  await tx(token.configureTradingGate(launch.target));
  await tx(launch.openTrading());
  await tx(token.mint(deployer.address, 10n ** 30n));
  for (const h of holdersOfTokens) await tx(token.transfer(h.address, 100n * M));
  const key = [ethers.ZeroAddress, token.target, 3000, 60, ethers.ZeroAddress];
  await tx(PM.initialize(key, sqrt));
  await tx(token.approve(LIQ.target, ethers.MaxUint256));
  const [n0] = amounts(liq, sqrt, 0);
  await tx(liqModify(key, TL, TU, liq, ethers.ZeroHash, { value: n0 * 2n + E18 }));
  return { key, token, poolId: poolIdOf(key), approved: new Set() };
}

/// What a burn of `got` pays after a buy that put `x` wei in and took `got` tokens out (from a quote, before running
/// it): the share then.
const burnAfterBuy = (pre, x, got) => ((pre.e + x) * got) / (pre.s + got);

/// Buys on Uniswap with 0.01%, 0.1%, 1%, 10%, 50%, 100% and 300% of the pool's ETH, each time burning what was bought
/// (each in a snapshot): the share of the ETH spent that comes back at each size, and the best.
const BUY_SIZES = [1n, 10n, 100n, 1000n, 5000n, 10000n, 30000n]; // parts of 10,000
async function bestBuyThenBurn(X, who) {
  const s = await st(X);
  const backs = [];
  for (const f of BUY_SIZES) {
    const x = (s.e * f) / 10000n;
    backs.push(await within(async () => { const b = await buyIn(X, who, x); const r = await burnH(X, who, b.tokens); return ratio(r.got, -b.eth); }));
  }
  return { backs, back: Math.max(...backs) };
}

/// Sells on Uniswap while the next piece pays more than burning it, then burns the rest ("whichever pays more").
async function bestExit(L, who, h) {
  const pre = await st(L);
  const dq = h / 2000n;
  const sellBeats = async (q) => {
    const a = q === 0n ? 0n : (await quote(L, false, true, q)).v;
    const b = (await quote(L, false, true, q + dq)).v;
    // the piece's sale price beats what a burn pays after selling q: the share then
    return (b - a) * (pre.s - q) > (pre.e - a) * dq;
  };
  let q = 0n;
  if (await sellBeats(0n)) {
    let lo = 0n, hi = h - dq;
    if (await sellBeats(hi)) lo = hi;
    else while (hi - lo > dq) { const mid = (lo + hi) / 2n; if (await sellBeats(mid)) lo = mid; else hi = mid; }
    q = lo + dq;
    if (q > h) q = h;
  }
  let got = 0n, sold = 0n, burned = 0n;
  if (q > 0n) { const r = await sellIn(L, who, q); got += r.eth; sold = q; }
  if (h - q > 0n) { const r = await burnH(L, who, h - q); got += r.got; burned = h - q; }
  return { got, sold, burned };
}

/// The buy size that gains most by buying now and burning what it buys, from a search over V4Quoter's quotes (what a
/// burn of what it buys would then pay, less what it spends); at least 0.01% of the pool's ETH.
async function bestBuySize(X) {
  const pre = await st(X);
  const gainAt = async (x) => { if (x === 0n) return 0n; const q = await quote(X, true, true, x); return q.ok ? burnAfterBuy(pre, x, q.v) - x : -x; };
  let lo = 0n, hi = pre.e * 4n;
  for (let k = 0; k < 60; k++) { const m1 = lo + (hi - lo) / 3n, m2 = hi - (hi - lo) / 3n; if ((await gainAt(m1)) < (await gainAt(m2))) lo = m1; else hi = m2; }
  let x = (lo + hi) / 2n;
  if (x < pre.e / 10000n) x = pre.e / 10000n; // no gain anywhere: try 0.01% of the pool's ETH
  return { x, worked: await gainAt(x), got: (await quote(X, true, true, x)).v, pre };
}
/// The best buy then burn from the state now, by someone holding no tokens: the size from bestBuySize, then run on chain.
async function bestBuyBurn(X, who) {
  const { x, worked, pre } = await bestBuySize(X);
  const b = await buyIn(X, who, x);
  const br = await burnH(X, who, b.tokens);
  return { x, worked, spent: -b.eth, got: br.got, gain: br.got + b.eth, exact: br.got === br.x.out && br.post.sqrt === br.pre.sqrt, pre, post: await st(X) };
}

// =====================================================================================================================
// 3a. The 83% example, with both openings
// =====================================================================================================================
const OPENINGS = [
  { id: "today", short: "as D17 opens today", name: "opened as D17 opens today: all 45M with 93% of the raise", opts: {} },
  { id: "paid", short: "at the price paid", name: "opened at the price paid: D17 hands over 41.85M and burns 3.15M itself", opts: { give: PAID_GIVE } }
];
const exampleSummary = {};
async function example(O) {
  const L = await newLaunch(O.opts);
  const s0 = L.start;
  const share0 = s0.share / ratio(P, E18);
  const price0 = s0.price / ratio(P, E18);
  results.setup[`example_${O.id}`] = { poolEth: s0.e, poolTokens: s0.pt, holders: s0.s, liquidity: s0.liq, opened: L.opened, sqrt: s0.sqrt, supplyBefore: L.supplyBeforeOpen, supplyAfter: s0.ts, d17Burned: L.d17Burned };
  table(`3a. The 83% example ${O.name} (45% sold, 45% for the pool, 5% creator, 5% dead; everyone paid the same price)`, [
    { what: "pool ETH", value: `${eth(s0.e)} ETH (${pct(ratio(s0.e, L.raise))} of the raise)` },
    { what: "pool tokens", value: `${mtok(s0.pt)} (${L.d17Burned === 0n ? "all of the 45M; the open burns nothing" : `D17 burned the other ${mtok(L.d17Burned)} itself; the open burns nothing`})` },
    { what: "total supply before / after the open", value: `${mtok(L.supplyBeforeOpen)} / ${mtok(s0.ts)}` },
    { what: "holders' tokens", value: mtok(s0.s) },
    { what: "price", value: `${pct(price0)} of the price paid` },
    { what: "share (what a burn pays, from a day after the open)", value: `${pct(share0)} of the price paid` },
    { what: "the position", value: `${s0.liq} liquidity, full range ${TL}..${TU}; held ${s0.ethHeld} wei ETH, ${s0.tokHeld} token units` }
  ]);
  const [ja0, ja1] = amounts(s0.liq, s0.sqrt, s0.tick);
  check("3a", `${O.short}: the hook's amounts equal Uniswap's formula in JS (full-range sqrt prices right)`, ja0 === s0.a0 && ja1 === s0.a1, `${ja0} / ${ja1}`);
  const wantPrice = O.id === "today" ? 0.93 : 1;
  check("3a", `${O.short}: the pool opens with its price above the share (${mtok(s0.pt)} pool tokens, ${mtok(s0.s)} holders' tokens); every burn here runs after the day burns wait for`, s0.pt <= s0.s && s0.price > s0.share && (await latestTime()) >= L.openedAt + L.delay, `price ${pct(price0)}, share ${pct(share0)}`);
  check("3a", `${O.short}: every token handed over and all the ETH go in (dust aside), nothing burned by the open, price ${pct(wantPrice)}, share 83.70%`,
    absn(s0.pt - L.give) <= 10n ** 3n && absn(s0.e - L.W) <= 10n && s0.ts === L.supplyBeforeOpen && Math.abs(price0 - wantPrice) < 1e-6 && Math.abs(share0 - 0.837) < 1e-9,
    `${s0.pt} of ${L.give} pool tokens, ${s0.e} wei, price ${price0}`);

  // everyone burns: ten groups of 4.5M, then the creator
  const holders = [...groups.map((g, i) => ({ name: `group ${i + 1}`, who: g, q: L.per })), { name: "creator", who: creatorEOA, q: CREATOR }];
  const burnRows = [];
  const allBurn = await within(async () => {
    const out = [];
    for (const h of holders) {
      const r = await burnH(L, h.who, h.q);
      out.push({ ...h, r });
      burnRows.push({ holder: h.name, tokens: mtok(h.q), got: `${eth(r.got, 6)} ETH`, "of the price paid": pct(ofPaid(r.got, h.q), 4), "exactly as worked out": r.got === r.x.out ? "yes" : `no (${r.got} vs ${r.x.out})`, "price unchanged": r.post.sqrt === r.pre.sqrt ? "yes" : "no" });
    }
    return { out, end: await st(L) };
  });
  const burnWei = allBurn.out.map((o) => o.r.got);
  table(`3a. ${O.short}: everyone burns, ten groups of 4.5M, then the creator`, burnRows);
  const pcts = allBurn.out.map((o) => ofPaid(o.r.got, o.q));
  check("3a", `${O.short}: everyone burns: each gets 83.70% of the price paid, first or last`, pcts.every((p) => Math.abs(p - 0.837) < 1e-9), pcts.map((p) => pct(p, 6)).join(" "));
  check("3a", `${O.short}: everyone burns: every payout exactly as worked out in JS, price never moved`, allBurn.out.every((o) => o.r.got === o.r.x.out && o.r.post.sqrt === o.r.pre.sqrt));
  check("3a", `${O.short}: everyone burns: the pool ends with 0 liquidity and at most dust ETH`, allBurn.end.e <= 10n && allBurn.end.liq === 0n, `ETH ${allBurn.end.e} wei, liquidity ${allBurn.end.liq}, unowned token units in Uniswap ${allBurn.end.s}`);
  table(`3a. ${O.short}: what is left after everyone burns`, [{ "pool ETH": `${allBurn.end.e} wei`, "hook liquidity": String(allBurn.end.liq), "token units left in Uniswap (its rounding)": String(allBurn.end.s), "pool liquidity (Uniswap)": String(allBurn.end.poolLiquidity), "total supply": mtok(allBurn.end.ts), "at the dead address": mtok(allBurn.end.dead) }]);

  // five random orders
  const orderRows = [];
  let ordersOk = true;
  for (let seed = 1; seed <= 5; seed++) {
    const r = await within(async () => {
      const order = shuffle([...holders], seed);
      const ps = [];
      for (const h of order) { const b = await burnH(L, h.who, h.q); ps.push(ofPaid(b.got, h.q)); if (b.got !== b.x.out) ordersOk = false; }
      return { order: order.map((h) => (h.name === "creator" ? "C" : h.name.slice(6))).join(","), ps, end: await st(L) };
    });
    if (!(r.end.e <= 10n && r.end.liq === 0n && r.ps.every((p) => Math.abs(p - 0.837) < 1e-9))) ordersOk = false;
    orderRows.push({ order: r.order, lowest: pct(Math.min(...r.ps), 6), highest: pct(Math.max(...r.ps), 6), "ETH left": `${r.end.e} wei`, "liquidity left": String(r.end.liq) });
  }
  table(`3a. ${O.short}: five random orders of burns`, orderRows);
  check("3a", `${O.short}: five random orders: everyone 83.70%, 0 liquidity and at most dust ETH left`, ordersOk);

  // each group uses whichever pays more, then the creator
  const bestRows = [];
  const best = await within(async () => {
    const out = [], wei = [], sold = [];
    for (const h of holders) {
      const r = await bestExit(L, h.who, h.q);
      out.push(ofPaid(r.got, h.q));
      wei.push(r.got);
      sold.push(r.sold);
      bestRows.push({ holder: h.name, "sold on Uniswap": mtok(r.sold), burned: mtok(r.burned), got: `${eth(r.got, 6)} ETH`, "of the price paid": pct(ofPaid(r.got, h.q)) });
    }
    return { out, wei, sold, end: await st(L) };
  });
  table(`3a. ${O.short}: each holder uses whichever pays more (sell on Uniswap while it beats the burn, then burn)`, bestRows);
  table(`3a. ${O.short}: left after that run`, [{ "pool ETH": `${best.end.e} wei`, "hook liquidity": String(best.end.liq) }]);
  check("3a", `${O.short}: whichever pays more: the first group above 83.70%, everyone after it the same lower %, dust ETH left`, best.out[0] > share0 && best.out.slice(1).every((p) => Math.abs(p - best.out[1]) < 1e-6) && best.out[1] < share0 && best.end.e <= 10n && best.end.liq === 0n, best.out.map((p) => pct(p)).join(" "));

  // ten groups sell on Uniswap (today's behaviour). The price opens above what a burn pays: group 1's first tokens (what
  // its own best exit sells) sell above it; `cross` is the pool once they have, where the sales below it start
  const sellRun = await within(async () => {
    const cross = await within(async () => { const r = await sellIn(L, groups[0], best.sold[0]); return { got: r.eth, s: await st(L) }; });
    const rows = [], ps = [], wei = [];
    for (let i = 0; i < 10; i++) {
      const r = await sellIn(L, groups[i], L.per);
      wei.push(r.eth);
      ps.push(ofPaid(r.eth, L.per));
      rows.push({ seller: `group ${i + 1}`, got: `${eth(r.eth, 6)} ETH`, "of the price paid": pct(ps[i]), "Uniswap Swap event (ETH, tokens)": `${eth(r.sw.amount0, 6)}, ${mtok(r.sw.amount1)}` });
    }
    const end = await st(L);
    // everyone sells: the creator sells its 5M too
    const allSell = await within(async () => { const r = await sellIn(L, creatorEOA, CREATOR); return { got: r.eth, end: await st(L) }; });
    // who can take the ETH left if the creator keeps its 5M: the creator alone, or an outsider who buys the cheap tokens first
    const creatorAlone = await within(async () => { const r = await burnH(L, creatorEOA, CREATOR); return { got: r.got, end: r.post }; });
    const gainAt = async (x) => {
      const q = await quote(L, true, true, x);
      if (!q.ok) return { gain: -x, got: 0n };
      return { gain: burnAfterBuy(end, x, q.v) - x, got: q.v };
    };
    let lo = 0n, hi = end.e * 4n;
    for (let k = 0; k < 60; k++) { const m1 = lo + (hi - lo) / 3n, m2 = hi - (hi - lo) / 3n; if ((await gainAt(m1)).gain < (await gainAt(m2)).gain) lo = m1; else hi = m2; }
    const xBest = (lo + hi) / 2n;
    const outsiderRun = await within(async () => {
      const b = await buyIn(L, outsider, xBest);
      const r = await burnH(L, outsider, b.tokens);
      const c = await burnH(L, creatorEOA, CREATOR);
      return { spent: -b.eth, got: r.got, creator: c.got, burnExact: r.got === r.x.out && c.got === c.x.out, end: await st(L) };
    });
    return { rows, ps, wei, end, allSell, creatorAlone, xBest, outsiderRun, cross };
  });
  table(`3a. ${O.short}: ten groups sell on Uniswap in turn (today's behaviour, run on this pool)`, sellRun.rows);
  const sellLeft = ratio(sellRun.end.e, s0.e);
  const allSellLeft = ratio(sellRun.allSell.end.e, s0.e);
  const allSellLeftOfRaise = ratio(sellRun.allSell.end.e, L.raise);
  const creatorSale = ofPaid(sellRun.allSell.got, CREATOR);
  table(`3a. ${O.short}: after the ten sales, and if the creator then sells its 5M too (everyone sells)`, [
    { after: "the ten sales (the creator keeps 5M)", "pool ETH left": `${eth(sellRun.end.e)} ETH (${pct(sellLeft)} of the pool's ETH, ${pct(ratio(sellRun.end.e, L.raise))} of the raise)`, price: `${pct(sellRun.end.price / ratio(P, E18))} of the price paid`, "the 5M still held: share, what a burn pays": `${pct(sellRun.end.share / ratio(P, E18))}, ${pct(sellRun.end.value / ratio(P, E18))} of the price paid` },
    { after: `the creator's sale too (it gets ${pct(creatorSale)} of the price paid)`, "pool ETH left": `${eth(sellRun.allSell.end.e)} ETH (${pct(allSellLeft)} of the pool's ETH, ${pct(allSellLeftOfRaise)} of the raise)`, price: `${pct(sellRun.allSell.end.price / ratio(P, E18))} of the price paid`, "the 5M still held: share, what a burn pays": "" }
  ]);
  const sellersGot = sellRun.wei.reduce((a, b) => a + b, 0n);
  const burnsPaid = burnWei.slice(0, 10).reduce((a, b) => a + b, 0n);
  const lost = burnsPaid - sellersGot;
  const bestPaid = best.wei.slice(0, 10).reduce((a, b) => a + b, 0n);
  const lostVsBest = bestPaid - sellersGot;
  const o = sellRun.outsiderRun;
  const outsiderGain = o.got - o.spent;
  // from where the sales reach what a burn pays: what the tokens sold after that burned for then, less what they got
  const cr = sellRun.cross;
  const lostBelow = expectBurn(cr.s, SOLD - best.sold[0]).out - (sellersGot - cr.got);
  const creatorAtCross = expectBurn(cr.s, CREATOR).out;
  table(`3a. ${O.short}: who can take the ETH left after the Uniswap-only run`, [
    { who: "the creator burns its 5M (nobody else acts)", gets: `${eth(sellRun.creatorAlone.got)} ETH, all the pool's ETH left (${sellRun.creatorAlone.end.e} wei stay)`, "of the price paid": pct(ofPaid(sellRun.creatorAlone.got, CREATOR)) },
    { who: "an outsider buys the cheap tokens and burns them (best size)", gets: `spends ${eth(o.spent)} ETH, gets ${eth(o.got)} ETH: gains ${eth(outsiderGain)} ETH`, "of the price paid": "" },
    { who: "then the creator burns its 5M", gets: `${eth(o.creator)} ETH (its burn paid ${eth(burnWei[10])} before the sales)`, "of the price paid": pct(ofPaid(o.creator, CREATOR)) },
    { who: "the ten sellers against everyone burning (83.70% each)", gets: `got ${eth(sellersGot)} ETH, burning paid ${eth(burnsPaid)}: gave up ${eth(lost)} ETH`, "of the price paid": "" },
    { who: "the ten sellers against their own best (whichever pays more)", gets: `that paid ${eth(bestPaid)}: gave up ${eth(lostVsBest)} ETH`, "of the price paid": "" },
    { who: "the outsider's gain against what the sellers gave up against burning", gets: `${pct(ratio(outsiderGain, lost))} of it (${pct(ratio(outsiderGain, lostVsBest))} against their own best)`, "of the price paid": "" },
    { who: `from where the sales reach what a burn pays (group 1's first ${mtok(best.sold[0])} sell above it)`, gets: `the sales after that gave up ${eth(lostBelow)} ETH against burning then; the outsider's gain is ${pct(ratio(outsiderGain, lostBelow))} of it; the creator's burn paid ${eth(creatorAtCross)} ETH then`, "of the price paid": pct(ofPaid(creatorAtCross, CREATOR)) },
    { who: "left after the outsider and the creator (no holders left)", gets: `${eth(o.end.e)} ETH (${pct(ratio(o.end.e, s0.e))} of the pool's ETH at the open), with ${mtok(o.end.pt)} unsold tokens at ${pct(o.end.price / ratio(P, E18))} of the price paid`, "of the price paid": "" }
  ]);
  check("3a", `${O.short}: Uniswap-only: the first group gets the market price above the share, later groups less, ETH stays in the pool (creator's sale too)`, sellRun.ps[0] > share0 && sellRun.ps[9] < sellRun.ps[0] && sellLeft > 0.4 && allSellLeft > 0.4 && allSellLeft < sellLeft, `${sellRun.ps.map((p) => pct(p)).join(" ")}; left ${pct(sellLeft)}, ${pct(allSellLeft)} with the creator`);
  check("3a", `${O.short}: after the ten sales the creator's 5M alone burns for all the ETH left (${pct(ofPaid(sellRun.creatorAlone.got, CREATOR))} of what it paid) and the pool empties`, sellRun.end.e - sellRun.creatorAlone.got <= 10n && sellRun.creatorAlone.end.e <= 10n && sellRun.creatorAlone.end.liq === 0n, `${sellRun.creatorAlone.end.e} wei left`);
  check("3a", `${O.short}: an outsider who buys the cheap tokens and burns them gains less than the sellers gave up against burning once the price was down at what a burn pays`, outsiderGain > 0n && outsiderGain < lostBelow && o.burnExact, `${eth(outsiderGain)} of ${eth(lostBelow)} ETH (${pct(ratio(outsiderGain, lost))} of ${eth(lost)} against everyone burning from the open)`);
  check("3a", `${O.short}: the holder who did not sell ends at or above what its burn paid once the price was down at what a burn pays, and the pool empties`, o.creator >= creatorAtCross && o.end.e <= 10n && o.end.liq === 0n, `${pct(ofPaid(o.creator, CREATOR), 4)} vs ${pct(ofPaid(creatorAtCross, CREATOR), 4)} (${pct(ofPaid(burnWei[10], CREATOR), 4)} at the open)`);

  // buyers lift the price to 4 times the opening price; then everyone leaves, each using whichever pays more
  const upRun = await within(async () => {
    const pre = await st(L);
    const b = await buyIn(L, buyer, (pre.a0 * 1000n) / 997n);
    const up = await st(L);
    const sale = (await quote(L, false, true, L.per)).v; // selling 4.5M on Uniswap then
    const burnNow = expectBurn(up, L.per).out; // burning 4.5M then
    const everyone = [...holders, { name: "the buyer", who: buyer, q: b.tokens, cost: -b.eth }];
    const allBurn = await within(async () => { // if everyone burns instead, nobody selling
      const ps = [];
      for (const h of everyone) ps.push(ratio((await burnH(L, h.who, h.q)).got, h.cost ?? (h.q * P) / E18));
      return { ps, end: await st(L) };
    });
    const rows = [], outs = [];
    for (const h of everyone) {
      const paidFor = h.cost ?? (h.q * P) / E18;
      const r = await bestExit(L, h.who, h.q);
      outs.push(ratio(r.got, paidFor));
      rows.push({ holder: h.name, "sold on Uniswap": mtok(r.sold), burned: mtok(r.burned), "of what it paid": pct(ratio(r.got, paidFor)) });
    }
    return { b, up, sale, burnNow, allBurn, rows, outs, end: await st(L) };
  });
  const up = upRun.up;
  const ab = upRun.allBurn;
  table(`3a. ${O.short}: buyers lift the price to ${(up.price / s0.price).toFixed(2)} times the opening price (a buy of ${pct(ratio(-upRun.b.eth, s0.e))} of the pool's ETH)`, [
    { what: "price", value: `${pct(up.price / ratio(P, E18))} of the price paid` },
    { what: "holders' share of the pool's ETH", value: `${pct(up.share / ratio(P, E18))} of the price paid` },
    { what: "a burn of 4.5M pays (the share)", value: `${pct(ofPaid(upRun.burnNow, L.per))} of the price paid` },
    { what: "a sale of 4.5M on Uniswap gets", value: `${pct(ofPaid(upRun.sale, L.per))} of the price paid` },
    { what: "if everyone burns instead, nobody selling", value: `each holder ${pct(ab.ps[0], 4)} of what it paid, the buyer ${pct(ab.ps[11])}; ${ab.end.e} wei of the pool's ETH stays (${pct(ratio(ab.end.e, up.e))}), with ${mtok(ab.end.pt)} unsold tokens` }
  ]);
  table(`3a. ${O.short}: then everyone leaves in turn, each using whichever pays more`, upRun.rows);
  table(`3a. ${O.short}: left after that run (no holders left)`, [{ "pool ETH": `${eth(upRun.end.e)} ETH (${pct(ratio(upRun.end.e, up.e))} of the pool's ETH after the buy)`, "unsold tokens with it": mtok(upRun.end.pt), price: `${pct(upRun.end.price / ratio(P, E18))} of the price paid` }]);
  const shareNow = (up.e * L.per) / up.s; // E x 4.5M / S after the run-up
  check("3a", `${O.short}: after buyers lift the price 4 times, a burn pays the share (above the opening price) and a sale on Uniswap pays more`, upRun.burnNow <= shareNow && shareNow - upRun.burnNow <= 2n && ofPaid(upRun.burnNow, L.per) > wantPrice && upRun.sale > upRun.burnNow, `burn ${pct(ofPaid(upRun.burnNow, L.per))}, sale ${pct(ofPaid(upRun.sale, L.per))}`);
  check("3a", `${O.short}: after the run-up, if everyone burns, nobody selling: every holder the same share of the pool's ETH, and the pool empties`, ab.ps.slice(0, 11).every((p) => Math.abs(p - ab.ps[0]) < 1e-9) && Math.abs(ab.ps[0] - up.share / ratio(P, E18)) < 1e-9 && ab.end.e <= 10n && ab.end.liq === 0n, `${pct(ab.ps[0], 4)} each, the buyer ${pct(ab.ps[11])}; ${ab.end.e} wei left`);
  check("3a", `${O.short}: after the run-up, if everyone uses whichever pays more, the pool empties`, upRun.end.e <= 10n && upRun.end.liq === 0n, `${upRun.end.e} wei left`);

  exampleSummary[O.id] = { price: price0, share: share0, burns: pcts, sells: sellRun.ps, ethLeftOfPool: sellLeft, creatorSale, allSellLeftOfPool: allSellLeft, allSellLeftOfRaise, best: best.out, bestSold: bestRows[0]["sold on Uniswap"], creatorAlone: ofPaid(sellRun.creatorAlone.got, CREATOR), outsiderShareOfLoss: ratio(outsiderGain, lost), outsiderShareOfBestLoss: ratio(outsiderGain, lostVsBest), creatorBefore: ofPaid(burnWei[10], CREATOR), creatorAtCross: ofPaid(creatorAtCross, CREATOR), soldAboveFirst: best.sold[0], outsiderShareOfLossBelow: ratio(outsiderGain, lostBelow), creatorAfterOutsider: ofPaid(o.creator, CREATOR), leftAfterOutsiderOfPool: ratio(o.end.e, s0.e), up: { buyOfPool: ratio(-upRun.b.eth, s0.e), priceVsOpen: up.price / s0.price, share: up.share / ratio(P, E18), burn: ofPaid(upRun.burnNow, L.per), sale: ofPaid(upRun.sale, L.per), allBurn: ab.ps, allBurnLeftWei: ab.end.e, allBurnLeftOfPool: ratio(ab.end.e, up.e), exits: upRun.outs, leftWei: upRun.end.e, leftOfPoolAfterBuy: ratio(upRun.end.e, up.e), endPrice: upRun.end.price / ratio(P, E18) } };
  results.tests[`3a_example_${O.id}`] = { burns: burnRows, orders: orderRows, uniswapOnly: { rows: sellRun.rows, ethLeftOfPool: sellLeft, everyoneSells: { creatorSale, ethLeftOfPool: allSellLeft, ethLeftOfRaise: allSellLeftOfRaise }, creatorAlone: sellRun.creatorAlone.got, creatorAloneLeftWei: sellRun.creatorAlone.end.e, outsider: { spent: o.spent, got: o.got, gain: outsiderGain, creatorAfter: o.creator, leftEth: o.end.e }, sellersLostVsBurning: lost, sellersLostVsBest: lostVsBest, fromWhereSalesReachBurn: { soldAboveFirst: best.sold[0], sellersLost: lostBelow, creatorBurnThen: creatorAtCross } }, whicheverPaysMore: bestRows, afterRunUp: upRun.rows };
}
if (want("example")) {
  for (const O of OPENINGS) await example(O);
  const S = exampleSummary;
  const row = (what, f) => ({ "the example": what, ...Object.fromEntries(OPENINGS.filter((O) => S[O.id]).map((O) => [O.short, f(S[O.id])])) });
  table("3a. The example, both openings side by side (% of the price paid)", [
    row("price at the open", (x) => pct(x.price)),
    row("share at the open (what a burn pays, from a day after the open)", (x) => pct(x.share)),
    row("everyone burns", (x) => `${pct(Math.min(...x.burns))} each, 0 left`),
    row("ten groups sell on Uniswap (today; the creator keeps 5M)", (x) => `${pct(x.sells[0])} falling to ${pct(x.sells[9])}; ${pct(x.ethLeftOfPool)} of the pool's ETH left`),
    row("then the creator sells too (everyone sells)", (x) => `the creator ${pct(x.creatorSale)}; ${pct(x.allSellLeftOfPool)} of the pool's ETH left (${pct(x.allSellLeftOfRaise)} of the raise)`),
    row("each uses whichever pays more", (x) => `${pct(x.best[0])} (group 1 sells ${x.bestSold}), then ${pct(x.best[1])}`),
    row("after the ten sales, the creator's 5M burns for", (x) => `${pct(x.creatorAlone)} (all the ETH left); an outsider who buys and burns takes ${pct(x.outsiderShareOfLoss)} of what the sellers gave up against burning (${pct(x.outsiderShareOfLossBelow)} from where the price is down at what a burn pays), the creator then ${pct(x.creatorAfterOutsider)} (${pct(x.creatorBefore)} at the open, ${pct(x.creatorAtCross)} there)`),
    row("buyers lift the price 4 times: share / burn / sale of 4.5M", (x) => `${pct(x.up.share)} / ${pct(x.up.burn)} / ${pct(x.up.sale)}`),
    row("then if everyone burns, nobody selling", (x) => `${pct(x.up.allBurn[0])} each holder, ${pct(x.up.allBurn[11])} the buyer; ${x.up.allBurnLeftWei} wei stay`),
    row("then everyone leaves, whichever pays more", (x) => `${pct(x.up.exits[0])} first, ${pct(x.up.exits[10])} the creator, ${pct(x.up.exits[11])} the buyer; ${pct(x.up.leftOfPoolAfterBuy)} of the ETH left`)
  ]);
  results.tests["3a_summary"] = exampleSummary;
}

// =====================================================================================================================
// 3b. Normal operation untouched: the same swaps against a hookless pool with the same liquidity at the same price
// =====================================================================================================================
let gasRows = [];
if (want("normal")) {
  const L = await newLaunch({ skipLock: false }); // the swaps at the open run while burns still wait for the day
  const R = await refPool(L.start.sqrt, L.start.liq, [groups[0], groups[1]]);
  await tx(L.token.connect(groups[7]).transfer(groups[0].address, L.per)); // the seller holds 9M
  for (const g of groups.slice(3, 7)) await tx(L.token.connect(g).transfer(groups[1].address, L.per)); // the other LP holds 22.5M
  const compareAll = async (label) => {
    const s = await st(L);
    const rows = [];
    let allSame = true, eventsReal = true, quotesSame = true;
    for (const size of [1n, 10n]) {
      const ethAmt = (s.a0 * size) / 100n;
      const tokAmt = (s.a1 * size) / 100n;
      const kinds = [
        ["buy, exact ETH in", true, true, ethAmt],
        ["buy, exact tokens out", true, false, tokAmt],
        ["sell, exact tokens in", false, true, tokAmt],
        ["sell, exact ETH out", false, false, ethAmt]
      ];
      for (const [name, zf, exactIn, amt] of kinds) {
        const run = async (X, who) => within(async () => {
          const q = await quote(X, zf, exactIn, amt);
          const r = zf ? (exactIn ? await buyIn(X, who, amt) : await buyOut(X, who, amt)) : exactIn ? await sellIn(X, who, amt) : await sellOut(X, who, amt);
          const slot = await slot0Of(X.poolId);
          return { q, r, slot };
        });
        const h = await run(L, zf ? buyer : groups[0]);
        const n = await run(R, zf ? buyer : groups[0]);
        const same = h.r.eth === n.r.eth && h.r.tokens === n.r.tokens && h.slot.sqrt === n.slot.sqrt && h.r.sw.amount0 === n.r.sw.amount0 && h.r.sw.amount1 === n.r.sw.amount1;
        const real = h.r.sw.amount0 === h.r.eth && h.r.sw.amount1 === h.r.tokens && h.r.sw.amount0 !== 0n && h.r.sw.amount1 !== 0n;
        const qs = h.q.v === n.q.v && h.q.v === (exactIn ? (zf ? h.r.tokens : h.r.eth) : zf ? -h.r.eth : -h.r.tokens);
        allSame &&= same; eventsReal &&= real; quotesSame &&= qs;
        rows.push({ swap: `${name}, ${size}%`, "this pool: ETH, tokens": `${eth(h.r.eth, 6)}, ${mtok(h.r.tokens, 4)}`, "same to the wei as hookless": same ? "yes" : "NO", "V4Quoter same, and = the swap": qs ? "yes" : "NO", "Swap event = real amounts": real ? "yes" : "NO", "gas this / hookless": `${h.r.gas} / ${n.r.gas}` });
        if (label.startsWith("at the open") && size === 1n) gasRows.push({ what: `${name}, 1% (V4Router)`, "this pool": String(h.r.gas), "hookless pool": String(n.r.gas), difference: String(h.r.gas - n.r.gas) });
      }
    }
    table(`3b. Normal operation ${label}: this launch's pool against a hookless pool with the same liquidity and price`, rows);
    check("3b", `${label}: all 8 swaps identical to the wei to the hookless pool (amounts and price after)`, allSame);
    check("3b", `${label}: V4Quoter quotes identical across both pools and equal to the swap`, quotesSame);
    check("3b", `${label}: Uniswap's own Swap event carries the real amounts`, eventsReal);
    return rows;
  };
  const lockedAtOpen = (await latestTime()) < L.openedAt + L.delay;
  const atOpen = await compareAll("at the open, while burns wait for the day");
  check("3b", "the swaps at the open ran before burns open (trading never waits)", lockedAtOpen);
  // a run to 4x in both pools: the same buy, then compare again
  const x4 = (L.start.a0 * 1000n) / 997n;
  const b1 = await buyIn(L, buyer, x4);
  const b2 = await buyIn(R, buyer, x4);
  const s4 = await st(L);
  check("3b", "the run to 4x is identical in both pools", b1.tokens === b2.tokens && b1.sw.sqrt === b2.sw.sqrt, `price now ${pct(s4.price / L.start.price)} of the open`);
  const at4 = await compareAll(`after a run to ${(s4.price / L.start.price).toFixed(2)}x`);
  const at4Waiting = (await latestTime()) < L.openedAt + L.delay;
  await skipLock(L); // the burn below needs the day to have passed
  // the same 8 swaps again once burns are open, before any burn: the end of the wait changes no trade
  const afterWait = await compareAll("once burns open, before any burn");
  check("3b", "the swaps after the run to 4x ran while burns still waited; the last 8 ran once burns were open", at4Waiting && (await latestTime()) >= L.openedAt + L.delay);

  // another LP adds its own liquidity; then a holder burns here, or on the hookless pool an LP withdraws the same
  // liquidity; then the same trades in both pools; then the LP removes
  const Lo = L.start.liq / 3n;
  const lp = groups[1];
  for (const X of [L, R]) await tx(X.token.connect(lp).approve(LIQ.target, ethers.MaxUint256));
  const lpModify = (X, delta, opts = {}) => LIQ.connect(lp)["modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"](X.key, [TL, TU, delta, ethers.id("lp")], "0x", opts);
  const xTrade = s4.a0 / 20n; // 5% of the pool's ETH
  const lpRound = async (X, between) => within(async () => {
    const e0 = await provider.getBalance(lp.address), t0 = await X.token.balanceOf(lp.address);
    const add = await tx(lpModify(X, Lo, { value: 10n ** 20n }));
    const lpBefore = await positionLiquidity(X.poolId, LIQ.target, TL, TU, ethers.id("lp"));
    const mid = await between();
    const lpAfter = await positionLiquidity(X.poolId, LIQ.target, TL, TU, ethers.id("lp"));
    const b = await buyIn(X, buyer, xTrade);
    const s = await sellIn(X, buyer, b.tokens);
    const s2 = await sellIn(X, groups[0], 2n * M);
    const rem = await tx(lpModify(X, -Lo));
    const e1 = await provider.getBalance(lp.address), t1 = await X.token.balanceOf(lp.address);
    return { eth: e1 - e0 + add.fee + rem.fee, tok: t1 - t0, mid, lpBefore, lpAfter, trades: [b.tokens, s.eth, s2.eth], sqrt: (await slot0Of(X.poolId)).sqrt };
  });
  const withBurn = await lpRound(L, () => burnH(L, groups[2], L.per));
  const removedByBurn = withBurn.mid.ev.liquidityRemoved;
  const withWithdraw = await lpRound(R, async () => tx(liqModify(R.key, TL, TU, -removedByBurn, ethers.ZeroHash)));
  const sameTrades = withBurn.trades.every((v, i) => v === withWithdraw.trades[i]) && withBurn.sqrt === withWithdraw.sqrt;
  table("3b. Another LP adds a third as much full-range liquidity; a holder burns 4.5M (hookless pool: an LP withdraws the same liquidity); a buy of 5% of the pool's ETH, its sale, a 2M sale; the LP removes", [
    { pool: "this pool: a holder burns", "LP's ETH, tokens back (net)": `${withBurn.eth} wei, ${withBurn.tok}`, between: `the burn takes ${removedByBurn} liquidity out and pays ${pct(ofPaid(withBurn.mid.got, L.per), 4)} of the price paid, exactly as worked out: ${withBurn.mid.got === withBurn.mid.x.out ? "yes" : "NO"}` },
    { pool: "hookless: an LP withdraws the same", "LP's ETH, tokens back (net)": `${withWithdraw.eth} wei, ${withWithdraw.tok}`, between: `trades and price after the same to the wei: ${sameTrades ? "yes" : "NO"}` }
  ]);
  check("3b", "another LP: a burn leaves its position untouched; with trades after it, it gets back to the wei what it gets in a hookless pool where another LP withdraws the same liquidity", withBurn.lpBefore === Lo && withBurn.lpAfter === Lo && withBurn.eth === withWithdraw.eth && withBurn.tok === withWithdraw.tok && sameTrades, `${withBurn.eth}/${withWithdraw.eth} wei, ${withBurn.tok}/${withWithdraw.tok}`);
  check("3b", "another LP: the burn still pays exactly as worked out (price unchanged)", withBurn.mid.got === withBurn.mid.x.out && withBurn.mid.post.sqrt === withBurn.mid.pre.sqrt);
  results.tests["3b_normal"] = { atOpen, at4, afterWait, lp: { withBurn: { eth: withBurn.eth, tok: withBurn.tok, burnGot: withBurn.mid.got, removed: removedByBurn }, hooklessWithdraw: { eth: withWithdraw.eth, tok: withWithdraw.tok }, sameTrades } };
}

// =====================================================================================================================
// 3c. Routing: what Uniswap's router reads
// =====================================================================================================================
if (want("routing")) {
  const L = await newLaunch();
  const flags = [
    ["before initialize", "shouldCallBeforeInitialize"], ["after initialize", "shouldCallAfterInitialize"],
    ["before add liquidity", "shouldCallBeforeAddLiquidity"], ["after add liquidity", "shouldCallAfterAddLiquidity"],
    ["before remove liquidity", "shouldCallBeforeRemoveLiquidity"], ["after remove liquidity", "shouldCallAfterRemoveLiquidity"],
    ["before swap", "shouldCallBeforeSwap"], ["after swap", "shouldCallAfterSwap"],
    ["before donate", "shouldCallBeforeDonate"], ["after donate", "shouldCallAfterDonate"]
  ];
  const rows = [];
  let only = true;
  for (const [name, fn] of flags) {
    const v = await HT[fn](L.hook.target);
    rows.push({ "Uniswap's Hooks library (HooksTest)": name, "calls the hook": v ? "yes" : "no" });
    if (v !== (name === "before initialize")) only = false;
  }
  const addr = BigInt(L.hook.target);
  const deltaBits = [[3, "before swap returns delta"], [2, "after swap returns delta"], [1, "after add liquidity returns delta"], [0, "after remove liquidity returns delta"]];
  for (const [b, name] of deltaBits) { const v = ((addr >> BigInt(b)) & 1n) === 1n; rows.push({ "Uniswap's Hooks library (HooksTest)": name, "calls the hook": v ? "yes" : "no" }); if (v) only = false; }
  table(`3c. Which calls Uniswap makes to the hook at ${L.hook.target} (low 14 bits 0x${(addr & 0x3fffn).toString(16)})`, rows);
  check("3c", "the hook's address carries only before-initialize: no swap, liquidity, donate or return-delta bits", only && (addr & 0x3fffn) === HOOK_FLAGS);
  check("3c", "Uniswap accepts the address as a hook on a static 0.3% pool (isValidHookAddress)", await HT.isValidHookAddress(L.hook.target, 3000));
  const slot = await slot0Of(L.poolId);
  const isDynamicFee = (fee) => fee === 0x800000;
  check("3c", "static fee: the key's fee is 3000 (not the dynamic flag) and the pool's LP fee is 3000", !isDynamicFee(3000) && slot.lpFee === 3000, `lpFee ${slot.lpFee}`);

  // uniroute's unvetted admission (uniroute-public, read 2026-11-30): src/lib/poolCaching/util/hookAdmission.ts
  // passesUnvettedHookGate, copied as written. Its blocksUnvettedHookAdmission comes from @uniswap/lib-v4-hooks (not on
  // npm); uniroute's own src/lib/poolCaching/ccaScheduledPools.ts (lines 493-520) defines it as "any hook WITHOUT swap
  // (beforeSwap, afterSwap) or custom-accounting (returns-delta) bits" passes, and says initialize-phase bits "only gate
  // pool CREATION". hookAdmission.test.ts admits an unlisted hook with no such bits on a static-fee pool.
  const ADDRESS_ZERO = ethers.ZeroAddress;
  const bit = (a, b) => ((BigInt(a) >> BigInt(b)) & 1n) === 1n;
  const hasSwapPermissions = (a) => bit(a, 7) || bit(a, 6); // beforeSwap, afterSwap
  const hasCustomAccountingPermissions = (a) => [3, 2, 1, 0].some((b) => bit(a, b)); // the four returns-delta bits
  const blocksUnvettedHookAdmission = (a) => hasSwapPermissions(a) || hasCustomAccountingPermissions(a);
  const passesUnvettedHookGate = (hook, isDyn, blocked = blocksUnvettedHookAdmission) => hook === ADDRESS_ZERO || (!blocked(hook) && !isDyn());
  const CANONICAL = { 75: 1, 100: 1, 375: 4, 500: 10, 2500: 25, 3000: 60, 9000: 90, 10000: 200 };
  const customCurve = ethers.getAddress("0x" + ((addr & ~0x3fffn) | (1n << 13n) | (1n << 11n) | (1n << 7n) | (1n << 5n) | (1n << 3n)).toString(16).padStart(40, "0"));
  const gateRows = [
    { hook: "this launch's hook", address: L.hook.target, "swap bits": hasSwapPermissions(L.hook.target) ? "yes" : "no", "custom accounting": hasCustomAccountingPermissions(L.hook.target) ? "yes" : "no", "passes unvetted": passesUnvettedHookGate(L.hook.target, () => isDynamicFee(3000)) ? "yes" : "no" },
    { hook: "the archived custom-curve hook's bits", address: customCurve, "swap bits": hasSwapPermissions(customCurve) ? "yes" : "no", "custom accounting": hasCustomAccountingPermissions(customCurve) ? "yes" : "no", "passes unvetted": passesUnvettedHookGate(customCurve, () => false) ? "yes" : "no" },
    { hook: "hookless", address: ADDRESS_ZERO, "swap bits": "no", "custom accounting": "no", "passes unvetted": passesUnvettedHookGate(ADDRESS_ZERO, () => false) ? "yes" : "no" }
  ];
  table("3c. Uniswap's router (uniroute) admission without vetting", gateRows);
  check("3c", "uniroute's unvetted gate admits this pool (no swap or custom-accounting bits, static fee, canonical 3000/60)", passesUnvettedHookGate(L.hook.target, () => isDynamicFee(3000)) && CANONICAL[3000] === 60);
  check("3c", "the archived custom-curve hook's bits would not pass it", !passesUnvettedHookGate(customCurve, () => false));
  const gateNote = "the gate as uniroute defines it (ccaScheduledPools.ts lines 493-520; S3SubgraphPoolDiscoverer.ts line 771: initialize-only bits have \"provably zero behavior\" after pool creation); not run against uniroute itself";
  const findNote = "uniroute finds a hooked pool only through its pool snapshot (S3SubgraphPoolDiscoverer, pool-cache TTLs of 900 s); its direct pairs for brand-new pools (TopPoolsSelector.ts step 10) cover V4 only on the hookless grid and listed hooks; NO_HOOKS requests skip it";
  console.log(`  ${gateNote}`);
  console.log(`  ${findNote}`);
  console.log(`  salts mined so far: ${saltTries.length}, average ${Math.round(saltTries.reduce((a, b) => a + b, 0) / saltTries.length)} tries (1 in 16,384 expected)`);
  results.tests["3c_routing"] = { hook: L.hook.target, lowBits: "0x" + (addr & 0x3fffn).toString(16), permissions: rows, gate: gateRows, gateSource: gateNote, discovery: findNote };
}

// =====================================================================================================================
// 3d. Burns
// =====================================================================================================================
if (want("burns")) {
  const L = await newLaunch();
  const others = [...groups.slice(1), creatorEOA];
  const before = await Promise.all(others.map((h) => L.token.balanceOf(h.address)));
  const r = await burnH(L, groups[0], L.per);
  const vb = before.map((b) => (r.pre.e * b) / r.pre.s);
  const va = before.map((b) => (r.post.e * b) / r.post.s);
  const diffs = va.map((v, i) => v - vb[i]);
  table("3d. One group burns 4.5M at the open", [
    { what: "paid", value: `${eth(r.got, 9)} ETH = ${pct(ofPaid(r.got, L.per), 6)} of the price paid` },
    { what: "E x amount / S, rounded down", value: `${r.x.owed} wei; paid ${r.got} (${r.x.owed - r.got} wei under)` },
    { what: "worked out in JS from the chain", value: `${r.x.out} wei: ${r.got === r.x.out ? "exact" : "DIFFERENT"}` },
    { what: "liquidity taken out", value: `${r.ev.liquidityRemoved} of ${r.pre.liq} (${pct(ratio(r.ev.liquidityRemoved, r.pre.liq), 4)}), pool tokens burned ${mtok(r.ev.poolTokensBurned, 4)}` },
    { what: "price before / after", value: `${r.pre.sqrt} / ${r.post.sqrt}` },
    { what: "each other holder's share (10 holders)", value: `changed by ${diffs.map(String).join(", ")} wei` },
    { what: "all other holders together", value: `+${othersUp(r)} wei` }
  ]);
  check("3d", "a burn leaves the price exactly where it was", r.post.sqrt === r.pre.sqrt);
  check("3d", "every other holder's share unchanged: 0 or +1 wei, never down", diffs.every((d) => d === 0n || d === 1n) && othersNotDown(r), diffs.join(","));
  check("3d", "the payout is exactly as worked out, at most 2 wei under the formula, never over", r.got === r.x.out && r.got <= r.x.owed && r.x.owed - r.got <= 2n);

  // many burns of odd sizes: exactness and rounding
  let exact = 0, maxShort = 0n, maxUp = 0n, n = 0, bad = 0;
  await within(async () => {
    const rnd = mulberry32(7);
    for (let k = 0; k < 40; k++) {
      const h = [...groups.slice(1), creatorEOA][k % 10];
      const bal = await L.token.balanceOf(h.address);
      if (bal === 0n) continue;
      const q = k % 7 === 6 ? bal : (bal * BigInt(1 + Math.floor(rnd() * 400))) / 1000n + BigInt(Math.floor(rnd() * 1e6));
      const b = await burnH(L, h, q > bal ? bal : q);
      n++;
      if (b.got === b.x.owed) exact++;
      if (b.x.owed - b.got > maxShort) maxShort = b.x.owed - b.got;
      if (othersUp(b) > maxUp) maxUp = othersUp(b);
      if (!(b.got === b.x.out && othersNotDown(b) && b.post.sqrt === b.pre.sqrt && b.got <= b.x.owed)) bad++;
    }
  });
  table(`3d. ${n} burns of odd sizes`, [{ burns: n, "paid exactly E x amount / S": exact, "most under it": `${maxShort} wei`, "most all others gained": `${maxUp} wei`, "any price move, share down, or payout not as worked out": bad }]);
  check("3d", `${n} odd burns: all as worked out, price fixed, nobody else's share down`, bad === 0 && maxShort <= 2n, `${exact}/${n} exact`);

  // a burn worth under 1 wei: it pays 0, and the wei Uniswap's rounding keeps from the removed slice can leave the pool
  // 1 wei short (the one way a burn can lower anyone else's share). Sizes from 1,000 token units up to 1 wei's worth.
  const tinyPre = await st(L);
  const tinyMax = tinyPre.s / tinyPre.e;
  let tinyN = 0, tinyShort = 0, tinyQ = 0n;
  for (let q = 1000n; q < tinyMax; q += 997n) {
    const x = expectBurn(tinyPre, q);
    tinyN++;
    if (x.eAfter * tinyPre.s < tinyPre.e * x.sAfter) { tinyShort++; if (!tinyQ) tinyQ = q; }
  }
  const tiny = tinyQ ? await within(async () => burnH(L, groups[1], tinyQ)) : null;
  table("3d. Burns worth under 1 wei (the JS copy of the burn over every 997th size, then one on chain)", [
    { what: "sizes tried", value: `${tinyN}, from 1,000 token units up to 1 wei's worth (${tinyMax} units)` },
    { what: "sizes that leave others' share lower", value: `${tinyShort} (${pct(tinyShort / tinyN)}); each pays 0` },
    { what: tiny ? `on chain: a burn of ${tinyQ} token units` : "on chain", value: tiny ? `pays ${tiny.got} wei (worked out: ${tiny.x.out}); pool ETH ${tiny.pre.e} -> ${tiny.post.e} wei; price unchanged: ${tiny.post.sqrt === tiny.pre.sqrt ? "yes" : "NO"}` : "none found" }
  ]);
  check("3d", "a burn worth under 1 wei pays 0, as worked out; the pool's ETH falls by at most 1 wei (the one way a burn lowers anyone else's share)", tiny && tiny.got === 0n && tiny.x.out === 0n && tiny.pre.e - tiny.post.e <= 1n && tiny.post.sqrt === tiny.pre.sqrt, tiny ? `${tiny.pre.e - tiny.post.e} wei, ${tinyShort} of ${tinyN} sizes` : "none found");

  // fees: trades accrue the 0.3% fee to the position; it counts in everyone's share; a burn collects it
  const fee = await within(async () => {
    const s0 = await st(L);
    for (let k = 0; k < 5; k++) {
      const b = await buyIn(L, buyer, s0.a0 / 10n);
      await sellIn(L, buyer, b.tokens);
    }
    const s1 = await st(L);
    const shareNoFees = ratio(s1.a0 + s1.ethHeld, s1.ts - s1.dead - (s1.a1 + s1.tokHeld));
    const b = await burnH(L, groups[3], L.per);
    return { s0, s1, shareNoFees, b };
  });
  table("3d. Fees: five buys of 10% of the pool's ETH, each sold back", [
    { what: "fees owed to the position", value: `${eth(fee.s1.f0, 6)} ETH and ${mtok(fee.s1.f1, 4)} tokens` },
    { what: "share at the open", value: pct(fee.s0.share / ratio(P, E18), 4) },
    { what: "share after the trades, without / with the fees", value: `${pct(fee.shareNoFees / ratio(P, E18), 4)} / ${pct(fee.s1.share / ratio(P, E18), 4)}` },
    { what: "a burn of 4.5M then", value: `pays ${pct(ofPaid(fee.b.got, L.per), 4)} of the price paid; collects the fees (owed after: ${fee.b.post.f0} wei, ${fee.b.post.f1}); token fees burned with the slice (${mtok(fee.b.ev.poolTokensBurned, 4)} pool tokens burned)` },
    { what: "share after the burn", value: pct(fee.b.post.share / ratio(P, E18), 4) }
  ]);
  check("3d", "fees raise everyone's share; the burn collects them and pays exactly; the share holds after it", fee.s1.share > fee.shareNoFees && fee.b.got === fee.b.x.out && fee.b.post.f0 === 0n && fee.b.post.f1 === 0n && othersNotDown(fee.b) && fee.b.post.sqrt === fee.b.pre.sqrt);
  results.tests["3d_burns"] = { one: { got: r.got, owed: r.x.owed, removed: r.ev.liquidityRemoved, diffs }, odd: { n, exact, maxShort, maxUp, bad }, underOneWei: { sizesTried: tinyN, sizesLeavingOthersLower: tinyShort, onChain: tiny ? { tokenUnits: tinyQ, paid: tiny.got, poolEthBefore: tiny.pre.e, poolEthAfter: tiny.post.e } : null }, fees: { f0: fee.s1.f0, f1: fee.s1.f1, shareOpen: fee.s0.share, shareNoFees: fee.shareNoFees, shareWithFees: fee.s1.share, burnGot: fee.b.got } };
}

// =====================================================================================================================
// 3e. Gaming
// =====================================================================================================================
if (want("gaming")) {
  const L = await newLaunch();
  const s0 = L.start;
  const rows = [];
  const pctSpent = (got, spent) => pct(ratio(got, spent));
  // 1. buy then burn, at the open, with both openings
  const Lpaid = await newLaunch({ give: PAID_GIVE });
  const buyBurn = {};
  for (const [opening, X] of [["as D17 opens today", L], ["at the price paid", Lpaid]]) {
    for (const f of [1n, 10n, 100n]) {
      const x = (X.start.e * f) / 100n;
      const r = await within(async () => { const b = await buyIn(X, outsider, x); const br = await burnH(X, outsider, b.tokens); return br.got; });
      rows.push({ opening, try: `buy with ${f}% of the pool's ETH, burn what was bought`, result: `back ${pctSpent(r, x)} of the ETH spent`, "loses?": r < x ? "yes" : "NO" });
      check("3e", `${opening}: buy then burn at ${f}% of the pool's ETH loses`, r < x, pctSpent(r, x));
      buyBurn[`${opening}, ${f}%`] = ratio(r, x);
    }
  }
  table("3e. Buy on Uniswap, then burn what was bought (at the open)", rows);
  // the bottom: sell on Uniswap until the price is down at the share
  const bottomState = async () => {
    const pre = await st(L);
    // the price after selling q tokens exact in, from Uniswap's swap math (one full-range position, no tick crossed)
    const after = (q) => { const lessFee = (q * 997000n) / 1000000n; const sqrt = pre.sqrt + (lessFee * Q96) / pre.liq; return sqrt; };
    let lo = 0n, hi = L.per;
    for (let k = 0; k < 80; k++) {
      const mid = (lo + hi) / 2n;
      const out = (await quote(L, false, true, mid)).v;
      const sq = after(mid);
      const priceAfter = (Q96 * Q96 * E18) / (sq * sq);
      const shareAfter = ((pre.e - out) * E18) / (pre.s - mid);
      if (priceAfter >= shareAfter) lo = mid; else hi = mid;
    }
    await sellIn(L, groups[9], lo);
    return st(L);
  };
  const attack = async (label, h, qf) => within(async () => {
    for (let i = 0; i < 5; i++) await tx(L.token.connect(groups[i]).transfer(attacker.address, L.per));
    const pre = await st(L);
    const plain = expectBurn(pre, h).out;
    const q = (h * qf) / 100n;
    const e0 = await provider.getBalance(attacker.address);
    let gas = 0n;
    const a = await sellIn(L, attacker, q); gas += a.rc.fee;
    const b = await burnH(L, attacker, h - q);
    const c = await buyOut(L, attacker, q); gas += c.rc.fee;
    const d = await burnH(L, attacker, q);
    const net = a.eth + b.got + c.eth + d.got;
    return { label, h, q, net, plain, gain: net - plain };
  });
  const attackRows = [];
  for (const where of ["at the open", "at the bottom (price down at the share)"]) {
    await within(async () => {
      if (where !== "at the open") { const b = await bottomState(); attackRows.push({ where, holding: "", "sold first": "", "against simply burning": `price ${pct(b.price / ratio(P, E18), 3)}, share ${pct(b.share / ratio(P, E18), 3)} of the price paid` }); }
      for (const h of [L.per, 5n * L.per]) for (const qf of [20n, 50n, 90n]) {
        const r = await attack(where, h, qf);
        attackRows.push({ where, holding: mtok(h), "sold first": `${qf}%`, "against simply burning": `${r.gain >= 0n ? "+" : ""}${eth(r.gain, 6)} ETH (${pct(ratio(r.gain, r.plain), 3)})` });
        check("3e", `sell first, burn the rest, buy back, burn (${where}, ${mtok(h)}, ${qf}%): worse than simply burning`, r.gain < 0n, eth(r.gain, 6));
      }
    });
  }
  table("3e. Holding h: sell part on Uniswap, burn the rest, buy the part back, burn it too", attackRows);

  // sandwiching another holder's burn
  const sandRows = [];
  for (const q of [M, L.per]) {
    for (const order of ["sell before, buy back after", "buy before, sell after"]) {
      const r = await within(async () => {
        const victimPlain = await within(async () => (await burnH(L, groups[8], L.per)).got);
        const pre = await st(L);
        let att = 0n;
        if (order.startsWith("sell")) att += (await sellIn(L, groups[0], q)).eth;
        else att += (await buyOut(L, attacker, q)).eth;
        const v = await burnH(L, groups[8], L.per);
        if (order.startsWith("sell")) att += (await buyOut(L, groups[0], q)).eth;
        else att += (await sellIn(L, attacker, q)).eth;
        const post = await st(L);
        return { att, victim: v.got - victimPlain, shareBefore: pre.share, shareAfter: post.share };
      });
      sandRows.push({ around: `a 4.5M burn, ${mtok(q)}`, order, attacker: `${eth(r.att, 6)} ETH`, "the burner vs no sandwich": `${r.victim >= 0n ? "+" : ""}${eth(r.victim, 6)} ETH`, "everyone else's share": `${pct(r.shareBefore / ratio(P, E18), 4)} -> ${pct(r.shareAfter / ratio(P, E18), 4)}` });
      check("3e", `sandwich (${order}, ${mtok(q)}): the attacker loses`, r.att < 0n, eth(r.att, 6));
    }
  }
  table("3e. Sandwiching another holder's burn (an ordinary trade either side; the burn itself never moves the price)", sandRows);

  // moving the price inside one transaction before a burn: buy, burn, sell back (and the reverse), against simply
  // burning and against the holder's own best plain exit (sell on Uniswap while that beats the burn, then burn)
  const flashRows = [];
  const F = await deploy(A.actor, deployer, PM.target, attacker.address);
  await provider.send("hardhat_setBalance", [F.target, ethers.toQuantity(10n ** 22n)]);
  const enc = (fn, args) => F.interface.encodeFunctionData(fn, args);
  for (const where of ["at the open", "at the bottom"]) {
    for (const [h, d, kind] of [[L.per, 10n * M, "buy"], [L.per, 20n * M, "buy"], [5n * L.per, 10n * M, "buy"], [5n * L.per, 20n * M, "buy"], [L.per, 4n * M, "sell"], [5n * L.per, 10n * M, "sell"]]) {
      const r = await within(async () => {
        if (where === "at the bottom") await bottomState();
        const n = Number(h / L.per);
        const pre = await st(L);
        const plain = expectBurn(pre, h).out;
        const bestPlain = await within(async () => {
          for (let i = 0; i < n; i++) await tx(L.token.connect(groups[i]).transfer(attacker.address, L.per));
          return (await bestExit(L, attacker, h)).got;
        });
        for (let i = 0; i < n; i++) await tx(L.token.connect(groups[i]).transfer(F.target, L.per));
        const calls = kind === "buy"
          ? [enc("swap", [L.key, true, d]), enc("burnAt", [L.hook.target, L.token.target, h]), enc("swap", [L.key, false, -d])]
          : [enc("swap", [L.key, false, -d]), enc("burnAt", [L.hook.target, L.token.target, h - d]), enc("swap", [L.key, true, d]), enc("burnAt", [L.hook.target, L.token.target, d])];
        const e0 = await provider.getBalance(F.target);
        await tx(F.connect(attacker).multi(calls));
        const e1 = await provider.getBalance(F.target);
        const post = await st(L);
        return { net: e1 - e0, plain, bestPlain, left: await L.token.balanceOf(F.target), shareBefore: pre.share, shareAfter: post.share };
      });
      const name = kind === "buy" ? `buy ${mtok(d, 0)}, burn ${mtok(h, 1)}, sell the ${mtok(d, 0)} back` : `sell ${mtok(d, 0)}, burn the other ${mtok(h - d, 1)}, buy ${mtok(d, 0)} back, burn them`;
      flashRows.push({ where, "in one transaction": name, "ETH back": eth(r.net, 6), "vs simply burning": `${r.net >= r.plain ? "+" : ""}${eth(r.net - r.plain, 6)}`, "vs its best plain exit": `${r.net >= r.bestPlain ? "+" : ""}${eth(r.net - r.bestPlain, 6)}`, "everyone else's share": `${pct(r.shareBefore / ratio(P, E18), 3)} -> ${pct(r.shareAfter / ratio(P, E18), 3)}` });
      check("3e", `in one transaction ${where}: ${name}: never beats the holder's best plain exit`, r.net < r.bestPlain && r.left === 0n, eth(r.net - r.bestPlain, 6));
      if (where === "at the bottom") check("3e", `in one transaction at the bottom: ${name}: worse than simply burning`, r.net < r.plain, eth(r.net - r.plain, 6));
    }
  }
  const probeTry = await within(async () => {
    await tx(L.token.connect(groups[0]).transfer(PROBE.target, L.per));
    return reverts(() => PROBE.run(L.key, L.hook.target, [[0, true, -(10n ** 17n)], [1, false, L.per]]));
  });
  flashRows.push({ where: "", "in one transaction": "a burn inside someone else's Uniswap unlock (swap and burn in one callback)", "ETH back": `refused: ${probeTry}`, "vs simply burning": "", "vs its best plain exit": "", "everyone else's share": "" });
  check("3e", "a burn cannot run inside another Uniswap unlock", probeTry === "AlreadyUnlocked", probeTry);
  table("3e. Moving the price inside one transaction around a burn (the attacker's own tokens)", flashRows);

  // outside burns and the dead address
  const giftRows = [];
  for (const [name, fn] of [["burns 4.5M outside the hook", (w) => L.token.connect(w).burn(L.per)], ["sends 4.5M to the dead address", (w) => L.token.connect(w).transfer(DEAD, L.per)]]) {
    const r = await within(async () => { const a = await st(L); await tx(fn(groups[4])); const b = await st(L); return { a, b }; });
    giftRows.push({ "a holder": name, "everyone else's share": `${pct(r.a.share / ratio(P, E18), 4)} -> ${pct(r.b.share / ratio(P, E18), 4)}`, "the giver gave up": `${eth((r.a.e * L.per) / r.a.s, 6)} ETH`, "pool ETH": `${eth(r.a.e)} -> ${eth(r.b.e)}` });
    check("3e", `a holder ${name}: only the giver loses, everyone else's share rises`, r.b.share > r.a.share && r.b.e === r.a.e && r.b.sqrt === r.a.sqrt);
  }
  table("3e. Burning outside the hook, sending to the dead address", giftRows);
  // two such gifts lift the share above the price (this pool opened above the share, so a burn pays the share with no
  // limit): everyone else then burns for the share and the pool empties. Someone holding no tokens can buy below the
  // share and burn first: measured against what the gifts were worth (what the 9M burned for before), and everyone
  // else's burns against before the gifts
  const ofPaidT = (x) => x / ratio(P, E18);
  const gift2 = await within(async () => {
    const before = await st(L);
    const gave = expectBurn(before, 2n * L.per).out;
    for (const g of [groups[4], groups[5]]) await tx(L.token.connect(g).transfer(DEAD, L.per));
    const a = await st(L);
    const rest = [...groups.filter((_, i) => i !== 4 && i !== 5), creatorEOA];
    const burnAll = async () => { const ps = []; for (const h of rest) { const q = await L.token.balanceOf(h.address); ps.push(ofPaid((await burnH(L, h, q)).got, q)); } return { ps, end: await st(L) }; };
    const plain = await within(burnAll);
    const take = await bestBuyBurn(L, outsider);
    const after = await burnAll();
    return { before, gave, a, ps: plain.ps, end: plain.end, take, after };
  });
  table("3e. Two groups send their 4.5M to the dead address, then everyone else burns", [
    { then: "everyone else burns", "share after the gifts, price": `${pct(ofPaidT(gift2.a.share), 3)}, ${pct(ofPaidT(gift2.a.price), 3)} of the price paid`, "each burn pays": `${pct(Math.min(...gift2.ps), 4)} to ${pct(Math.max(...gift2.ps), 4)} of what it paid`, "left in the pool": `${gift2.end.e} wei, liquidity ${gift2.end.liq}` },
    { then: `first someone with no tokens buys with ${pct(ratio(gift2.take.spent, gift2.a.e))} of the pool's ETH and burns (best size)`, "share after the gifts, price": `gains ${eth(gift2.take.gain, 6)} ETH: ${pct(ratio(gift2.take.gain, gift2.gave))} of what the gifts were worth`, "each burn pays": `${pct(Math.min(...gift2.after.ps), 4)} to ${pct(Math.max(...gift2.after.ps), 4)} of what it paid (${pct(ofPaidT(gift2.before.value), 4)} before the gifts)`, "left in the pool": `${gift2.after.end.e} wei, liquidity ${gift2.after.end.liq}` }
  ]);
  check("3e", "gifts that lift the share above the price: everyone else burns for the share, and the pool empties", gift2.a.share > gift2.a.price && gift2.ps.every((p) => Math.abs(p - ofPaidT(gift2.a.share)) < 1e-9) && gift2.end.e <= 10n && gift2.end.liq === 0n, `${pct(Math.min(...gift2.ps), 4)} each, ${gift2.end.e} wei left`);
  check("3e", "after the gifts, buying and burning gains less than the gifts were worth, and everyone else still burns for at least what they did before the gifts", gift2.take.exact && gift2.take.gain < gift2.gave && gift2.after.ps.every((p) => p >= ofPaidT(gift2.before.value) * (1 - 1e-12)) && gift2.after.end.e <= 10n, `${pct(ratio(gift2.take.gain, gift2.gave))} of the gifts; ${pct(Math.min(...gift2.after.ps), 4)} vs ${pct(ofPaidT(gift2.before.value), 4)}`);

  // a stranger with no tokens
  const sRows = [];
  const strangerTry = async (name, fn, expectOk = false) => {
    const e0 = await provider.getBalance(stranger.address);
    let gasPaid = 0n, err = null;
    try { const rc = await tx(fn()); gasPaid = rc.fee; } catch (e) { err = revertName(e); }
    const e1 = await provider.getBalance(stranger.address);
    const took = e1 - e0 + gasPaid;
    sRows.push({ try: name, result: err ? `refused: ${err}` : "went through", "ETH taken": eth(took > 0n ? took : 0n, 6) });
    return { err, took };
  };
  const s2 = await newLaunch({ open: false });
  const tries = [
    ["create the pool before the open (Uniswap calls the hook, it refuses)", () => PM.connect(stranger).initialize(s2.key, Q96)],
    ["create a pool with a fake key naming the hook (fee 500, spacing 10)", () => PM.connect(stranger).initialize([ethers.ZeroAddress, L.token.target, 500, 10, L.hook.target], Q96)],
    ["create a pool naming the hook with another token", () => PM.connect(stranger).initialize([ethers.ZeroAddress, weth.target, 3000, 60, L.hook.target], Q96)],
    ["create the launch's pool again after the open", () => PM.connect(stranger).initialize(L.key, Q96)],
    ["call the hook's beforeInitialize", () => L.hook.connect(stranger).beforeInitialize(stranger.address, L.key, Q96)],
    ["call the hook's unlockCallback", () => L.hook.connect(stranger).unlockCallback(coder.encode(["uint8", "bytes"], [2, coder.encode(["address", "uint256"], [groups[0].address, L.per])]))],
    ["open the pool", () => L.hook.connect(stranger).open()],
    ["burn with no tokens", () => L.hook.connect(stranger).burn(M, 0n)],
    ["burn 0", () => L.hook.connect(stranger).burn(0n, 0n)],
    ["send ETH to the hook", () => stranger.sendTransaction({ to: L.hook.target, value: E18 })],
    ["take the hook's liquidity out through a liquidity router", () => LIQ.connect(stranger)["modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"](L.key, [TL, TU, -(10n ** 18n), ethers.ZeroHash], "0x")],
    ["sell tokens it does not have through V4Router", () => V4R.connect(stranger).executeActions(v4Data(L.key, false, true, M, 0n))]
  ];
  let allRefused = true, tookAny = 0n;
  for (const [name, fn] of tries) { const r = await strangerTry(name, fn); if (!r.err) allRefused = false; if (r.took > 0n) tookAny += r.took; }
  const openedAfter = await reverts(() => s2.launch.openPool());
  sRows.push({ try: "(the vault then opens the pool the stranger tried to create first)", result: openedAfter ? `refused: ${openedAfter}` : "opened", "ETH taken": "" });
  const don = await within(async () => {
    const a = await st(L);
    await strangerTry("donate 0.1 ETH to the pool (a gift: allowed, as on any pool)", () => PROBE.connect(stranger).donate(L.key, 10n ** 17n, 0n, { value: 10n ** 17n }));
    const b = await st(L);
    return { a, b };
  });
  // re-entering from the ETH payout (a holder contract)
  const RE = await deploy(A.reenterer, deployer, L.hook.target, L.token.target, V4R.target);
  await provider.send("hardhat_setBalance", [RE.target, ethers.toQuantity(E18)]);
  const reRes = await within(async () => {
    await tx(L.token.connect(groups[5]).transfer(RE.target, L.per));
    const pre = await st(L);
    const x = expectBurn(pre, L.per);
    const b0 = await provider.getBalance(RE.target);
    await tx(RE.attack(L.per, V4R.interface.encodeFunctionData("executeActions", [v4Data(L.key, true, true, 10n ** 15n, 0n)])));
    const b1 = await provider.getBalance(RE.target);
    return { x, delta: b1 - b0, burnOk: await RE.burnOk(), burnErr: await RE.burnErr(), swapOk: await RE.swapOk() };
  });
  const reErr = (() => { try { return hookIface.parseError(reRes.burnErr)?.name; } catch { return reRes.burnErr; } })();
  sRows.push({ try: "a holder contract re-enters from its ETH payout: burns again, then buys", result: `burn refused (${reErr}); the buy went through as a normal trade: ${reRes.swapOk ? "yes" : "no"}; payout ${reRes.x.out === reRes.delta + 10n ** 15n ? "exact" : "check"}`, "ETH taken": "" });
  table("3e. A stranger with no tokens tries every path", sRows);
  check("3e", "a stranger: every path refused (pool creation, fake keys, callbacks, open, burn, ETH, liquidity) and 0 ETH taken", allRefused && tookAny === 0n, sRows.filter((r) => r.result === "went through").map((r) => r.try).join("; "));
  check("3e", "a stranger creating the pool first is refused; the vault still opens it", !openedAfter);
  check("3e", "a donation only raises everyone's share (the giver loses it)", don.b.share > don.a.share);
  check("3e", "re-entering from the payout: the second burn is refused; the first paid exactly", !reRes.burnOk && reErr === "Reentered" && reRes.x.out === reRes.delta + 10n ** 15n, `${reRes.delta}`);

  // tokens moved to a new wallet burn at the same rate
  const direct = await within(async () => (await burnH(L, groups[6], L.per)).got);
  const moved = await within(async () => { await tx(L.token.connect(groups[6]).transfer(fresh.address, L.per)); return (await burnH(L, fresh, L.per)).got; });
  table("3e. Tokens moved to a new wallet", [{ "the group burns 4.5M itself": `${direct} wei`, "a new wallet burns the same 4.5M": `${moved} wei`, same: direct === moved ? "yes" : "NO" }]);
  check("3e", "tokens moved to a new wallet burn for exactly the same (no list of contributors)", direct === moved);
  results.tests["3e_gaming"] = { rows, buyBurn, attackRows, sandRows, flashRows, giftRows, twoGifts: { shareAfter: ofPaidT(gift2.a.share), price: ofPaidT(gift2.a.price), burns: gift2.ps, leftWei: gift2.end.e, giftsWorth: gift2.gave, outsider: { spentOfPool: ratio(gift2.take.spent, gift2.a.e), gain: gift2.take.gain, gainOfGifts: ratio(gift2.take.gain, gift2.gave) }, burnsAfterOutsider: gift2.after.ps, valueBeforeGifts: ofPaidT(gift2.before.value), leftWeiAfterOutsider: gift2.after.end.e }, stranger: sRows, newWallet: { direct, moved } };
}

// =====================================================================================================================
// 3f. If people leave
// =====================================================================================================================
if (want("leave")) {
  const L = await newLaunch();
  const s0 = L.start;
  for (const h of [...groups, creatorEOA]) { const b = await L.token.balanceOf(h.address); await burnH(L, h, (b * 9n) / 10n); }
  const s1 = await st(L);
  const R = await refPool(s1.sqrt, s1.liq);
  const x = s0.e / 10n;
  const a = await within(async () => ({ r: await buyIn(L, buyer, x), s: await st(L) }));
  const b = await within(async () => ({ r: await buyIn(R, buyer, x) }));
  const qa = await quote(L, true, true, x);
  table("3f. 90% of every holding burned, then a buy of 10% of the starting ETH", [
    { what: "pool ETH", value: `${eth(s1.e)} ETH = ${pct(ratio(s1.e, s0.e), 4)} of the start` },
    { what: "price", value: `${s1.sqrt === s0.sqrt ? "unchanged" : "MOVED"} (${pct(s1.price / ratio(P, E18), 4)} of the price paid)` },
    { what: "the rest's share", value: `${pct(s1.share / ratio(P, E18), 4)} of the price paid` },
    { what: `buy ${eth(x)} ETH (10% of the starting ETH)`, value: `${mtok(a.r.tokens, 4)} tokens; a hookless pool with the same liquidity gives ${mtok(b.r.tokens, 4)}; V4Quoter ${mtok(qa.v, 4)}` },
    { what: "after the buy", value: `price ${pct(a.s.price / ratio(P, E18), 2)}, share ${pct(a.s.share / ratio(P, E18), 4)} of the price paid` }
  ]);
  check("3f", "after 90% leave: 10.00% of the pool's ETH, same price, the rest keep 83.70%", Math.abs(ratio(s1.e, s0.e) - 0.1) < 1e-6 && s1.sqrt === s0.sqrt && Math.abs(s1.share / s0.share - 1) < 1e-9);
  check("3f", "then a buy trades exactly as on a hookless pool and as V4Quoter quoted", a.r.tokens === b.r.tokens && a.r.tokens === qa.v);
  results.tests["3f_leave"] = { ethLeftOfStart: ratio(s1.e, s0.e), share: s1.share, buyTokens: a.r.tokens, refTokens: b.r.tokens };
}

// =====================================================================================================================
// 3g. Opening: everything handed over goes in, at the price it makes
// =====================================================================================================================
if (want("open")) {
  const rows = [];
  const show = (name, L) => {
    const s = L.start;
    rows.push({ case: name, "pool ETH": eth(s.e), "pool tokens": mtok(s.pt, 4), "holders' tokens": mtok(s.s, 4), "supply before / after the open": `${mtok(L.supplyBeforeOpen)} / ${mtok(s.ts)}`, price: `${pct(s.price / ratio(L.paid, E18), 3)} of paid`, share: `${pct(s.share / ratio(L.paid, E18), 3)} of paid`, "burns open": `${L.openedAt - L.openBlockTime === 0n ? "open's block" : "?"} + ${Number(L.delay) / 3600} h`, gas: String(L.openGas) });
    return s;
  };
  const ofP = (x) => x / ratio(P, E18);
  const allIn = (L) => absn(L.start.pt - L.give) <= 10n ** 3n && absn(L.start.e - L.W) <= 10n && L.start.ts === L.supplyBeforeOpen;
  const Ld = await newLaunch();
  const d = show("45/45/5/5 as D17 opens today: all 45M with 93% of the raise", Ld);
  check("3g", "as D17 opens today: all 45M and all the ETH go in, nothing burned; price 93.00%, share 83.70% of what was paid", allIn(Ld) && Math.abs(ofP(d.price) - 0.93) < 1e-6 && Math.abs(ofP(d.share) - 0.837) < 1e-9, `${pct(ofP(d.price), 4)}, ${pct(ofP(d.share), 4)}`);
  const Lp = await newLaunch({ give: PAID_GIVE });
  const pd = show("45/45/5/5, D17 hands over 41.85M for the price paid (burns 3.15M itself)", Lp);
  check("3g", "D17 hands over fewer tokens: all of them go in; price 100.00%, share 83.70%; the open burns nothing", allIn(Lp) && Math.abs(ofP(pd.price) - 1) < 1e-6 && Math.abs(ofP(pd.share) - 0.837) < 1e-9, `${pct(ofP(pd.price), 4)}, ${pct(ofP(pd.share), 4)}`);
  const Ll = await newLaunch({ sold: 40n * M, alloc: 60n * M, creator: 0n, dead: 0n });
  const lw = show("40% sold, 60% for the pool, no creator or dead tokens, as D17 opens today", Ll);
  check("3g", "40/60 as D17 opens today: price 62.00%, share 93.00% (the pool opens below the share)", allIn(Ll) && Math.abs(ofP(lw.price) - 0.62) < 1e-6 && Math.abs(ofP(lw.share) - 0.93) < 1e-9, `${pct(ofP(lw.price), 4)}, ${pct(ofP(lw.share), 4)}`);
  const Lv = await newLaunch({ viaEth: true });
  const ve = show("the pool's ETH sent as ETH instead of WETH", Lv);
  check("3g", "the open takes ETH as well as WETH: same pool", ve.e === d.e && ve.pt === d.pt && ve.sqrt === d.sqrt && ve.liq === d.liq);
  table("3g. Opening: everything the launch hands over goes in, at the price it makes", rows);

  // the default split right after burns open: its price opens above the share, so buys only lift it further above.
  // (40/60 and 20/80 open with their price below the share: what buying and burning takes there is in 3l)
  const L2 = await newLaunch(HEAVIER);
  check("3g", "20/80 as D17 opens today: price 23.25%, share 93.00%", allIn(L2) && Math.abs(ofP(L2.start.price) - 0.2325) < 1e-6 && Math.abs(ofP(L2.start.share) - 0.93) < 1e-9, `${pct(ofP(L2.start.price), 4)}, ${pct(ofP(L2.start.share), 4)}`);
  const SPLITS = [["45/45/5/5", Ld], ["40/60", Ll], ["20/80", L2]];
  const opens = [Ld, Lp, Ll, Lv, L2];
  check("3g", "every open records its block's time; burns open the launch's burn delay later (24 hours here)", opens.every((X) => X.openedAt === X.openBlockTime && X.openedAt > 0n) && (await Promise.all(opens.map(async (X) => (await X.hook.burnDelay()) === DAY && (await X.hook.burnsOpenAt()) === X.openedAt + DAY))).every(Boolean), opens.map((X) => String(X.openedAt)).join(", "));
  const buyRows = [];
  const freeTake = {};
  for (const [name, X] of SPLITS.slice(0, 1)) {
    const b = await bestBuyThenBurn(X, outsider);
    const best = await within(() => bestBuyBurn(X, outsider));
    b.bestGainOfPool = ratio(best.gain, X.start.e);
    freeTake[name] = b;
    buyRows.push({ split: name, "price, share (of what was paid)": `${pct(ofP(X.start.price))}, ${pct(ofP(X.start.share))}`, "buy then burn: ETH back at each size (0.01%, 0.1%, 1%, 10%, 50%, 100%, 300% of the pool's ETH)": b.backs.map((x) => pct(x)).join(", "), best: pct(b.back), "searched best size: gain, of the pool's ETH": pct(b.bestGainOfPool, 4) });
    check("3g", `${name}: no take: right after burns open, buying on Uniswap and burning what was bought loses at every size`, b.back < 1 && best.gain < 0n && best.exact, `best ${pct(b.back, 3)} back; searched ${eth(best.gain, 6)} ETH`);
  }
  table("3g. Buy on Uniswap, then burn what was bought, right after burns open", buyRows);

  // everyone burns the moment burns open, in the pools whose price opens below the share (40/60, 20/80): each gets the
  // share, first or last, and the pool empties: the pool's tokens burn with the ETH
  const deadRows = [];
  const deadRuns = {};
  for (const [name, X] of SPLITS.slice(1)) {
    const r = await within(async () => {
      const ps = [];
      let exact = true;
      for (const g of groups) { const b = await burnH(X, g, X.per); ps.push(ofPaid(b.got, X.per)); if (b.got !== b.x.out || b.post.sqrt !== b.pre.sqrt) exact = false; }
      return { ps, exact, end: await st(X) };
    });
    deadRuns[name] = { each: r.ps, ethLeftWei: r.end.e, liquidityLeft: r.end.liq, exact: r.exact };
    deadRows.push({ split: name, "each of ten groups gets": `${pct(Math.min(...r.ps), 4)} to ${pct(Math.max(...r.ps), 4)} of what it paid`, "left in the pool": `${r.end.e} wei, liquidity ${r.end.liq}`, "every burn as worked out, price unchanged": r.exact ? "yes" : "NO" });
    const want = ofP(X.start.share);
    check("3g", `${name}: if everyone burns as burns open, before anyone buys: each gets the share (${pct(want)} of what it paid), first or last, and the pool empties`, r.exact && r.ps.every((p) => Math.abs(p - want) < 1e-9) && r.end.e <= 10n && r.end.liq === 0n, `${pct(Math.min(...r.ps), 4)} each, ${r.end.e} wei left`);
  }
  table("3g. Everyone burns as burns open, in pools whose price opens below the share", deadRows);

  // after buyers push the price up, above the share: no take. A buy as large as the pool's ETH (in 20/80 a buy of half
  // of it still leaves the price below the share)
  const upRows = [];
  for (const [name, X] of SPLITS) {
    const r = await within(async () => {
      await buyIn(X, buyer, X.start.e); // a buy of 100% of the pool's ETH
      const s = await st(X);
      return { s, b: await bestBuyThenBurn(X, outsider), holder: (await within(async () => burnH(X, groups[2], X.per))).got };
    });
    upRows.push({ split: name, "after a buy of 100% of the pool's ETH: price, share, a burn pays": `${pct(ofP(r.s.price))}, ${pct(ofP(r.s.share))}, ${pct(ofP(r.s.value))}`, "a holder's burn": pct(ofPaid(r.holder, X.per)), "buy then burn, best size": `back ${pct(r.b.back)}` });
    check("3g", `${name}: after buyers push the price above the share (a buy of 100% of the pool's ETH), buying to burn loses at every size`, r.s.price > r.s.share && r.b.back < 1, `best ${pct(r.b.back, 3)} back`);
    freeTake[`${name} after a push up`] = r.b;
  }
  table("3g. After buyers push the price up", upRows);

  // after a dump: holders sell on Uniswap below what a burn pays them; someone holding no tokens then buys what they sold
  // and burns it (best size). (40/60: in 3l, at the open and once its price has reached the share.) Measured against
  // what those sellers gave up against burning (what their tokens burned for just before the dump, less what the sales got), and other holders' burns against just before the dump. In 45/45/5/5
  // the price opens above what a burn pays, so the dump starts once the first group's sales have brought it down there
  // (that part is a sale above the share, which takes from the others in any pool).
  const sellDown = async (X, who, h) => { const q = await within(async () => (await bestExit(X, who, h)).sold); await sellIn(X, who, q); return q; };
  const DUMPS = [
    ["45/45/5/5: group 1 sells all its 4.5M; the dump is the part after its sales reach what a burn pays", Ld, async (X) => [[groups[0], X.per - (await sellDown(X, groups[0], X.per))]]],
    ["45/45/5/5: group 1 sells down to what a burn pays and burns the rest; then group 2 sells all its 4.5M", Ld, async (X) => { await bestExit(X, groups[0], X.per); return [[groups[1], X.per]]; }],
    ["45/45/5/5: group 1 sells down to what a burn pays and burns the rest; then groups 2 to 6 sell all theirs", Ld, async (X) => { await bestExit(X, groups[0], X.per); return groups.slice(1, 6).map((g) => [g, X.per]); }]
  ];
  const dumpRows = [];
  const dumps = {};
  for (const [name, X, setup] of DUMPS) {
    const r = await within(async () => {
      const sellers = await setup(X);
      const before = await st(X);
      const sold = sellers.reduce((a, [, q]) => a + q, 0n);
      const burnValue = expectBurn(before, sold).out; // what the dumped tokens burned for just before the dump
      let got = 0n;
      for (const [who, q] of sellers) got += (await sellIn(X, who, q)).eth;
      const mid = await st(X);
      const take = await bestBuyBurn(X, outsider);
      return { before, sold, burnValue, got, mid, take };
    });
    const gaveUp = r.burnValue - r.got;
    const t = r.take;
    dumps[name] = { sold: r.sold, sellersGot: ratio(r.got, (r.sold * P) / E18), burnBefore: ratio(r.burnValue, (r.sold * P) / E18), gaveUp, outsiderSpentOfPool: ratio(t.spent, r.mid.e), outsiderGain: t.gain, gainOfGaveUp: ratio(t.gain, gaveUp), othersBefore: ofP(r.before.value), othersAfterDump: ofP(r.mid.value), othersAfter: ofP(t.post.value), priceBefore: ofP(r.before.price), priceAfterDump: ofP(r.mid.price) };
    dumpRows.push({ dump: name, "the sellers (of what they paid)": `${mtok(r.sold)} sold for ${pct(ratio(r.got, (r.sold * P) / E18))}; burning paid ${pct(ratio(r.burnValue, (r.sold * P) / E18))} just before`, "price before / after the dump": `${pct(ofP(r.before.price))} / ${pct(ofP(r.mid.price))}`, "best buy then burn after it": `spends ${pct(ratio(t.spent, r.mid.e))} of the pool's ETH, gains ${pct(ratio(t.gain, gaveUp))} of what the sellers gave up`, "a burn pays the others (before / after the dump / after the buy and burn)": `${pct(ofP(r.before.value), 3)} / ${pct(ofP(r.mid.value), 3)} / ${pct(ofP(t.post.value), 3)}` });
    check("3g", `${name}: buying and burning after it gains less than the sellers gave up against burning, and leaves everyone else at least where they were before the dump`, gaveUp > 0n && t.exact && t.gain < gaveUp && t.post.value >= r.before.value * (1 - 1e-12), `${pct(ratio(t.gain, gaveUp))} of it; ${pct(ofP(t.post.value), 4)} vs ${pct(ofP(r.before.value), 4)}`);
  }
  table("3g. After a dump below what a burn pays", dumpRows);

  // who can open
  const L = await newLaunch({ open: false });
  const o1 = await reverts(() => L.hook.connect(stranger).open());
  const o2 = await reverts(() => PM.connect(stranger).initialize(L.key, Q96));
  const o3 = await reverts(() => L.launch.openPool());
  const o4 = await reverts(() => L.launch.openPool());
  const o5 = await reverts(() => L.launch.exec(L.hook.target, L.hook.interface.encodeFunctionData("open", [])));
  table("3g. Who can open", [
    { try: "a stranger calls open", result: o1 ?? "went through" },
    { try: "a stranger creates the pool first (Uniswap calls the hook, it refuses)", result: o2 ?? "went through" },
    { try: "the vault opens", result: o3 ?? "opened" },
    { try: "the vault opens again", result: o4 ?? "went through" },
    { try: "the vault calls open again directly", result: o5 ?? "went through" }
  ]);
  check("3g", "only the vault opens, once; a stranger creating the pool first is refused and the open still works", o1 === "NotVault" && o2 === "PoolOpensOnlyThroughTheVault" && o3 === null && o4 === "AlreadyOpened" && o5 === "AlreadyOpened", `${o1}, ${o2}, ${o3}, ${o4}, ${o5}`);

  // a salt that misses the hook bits: the same init code (this token, this vault, 24 hours) at an address whose last 14
  // bits are not 0x2000. The constructor's Uniswap address check refuses it, so a deployer that runs CREATE2 with its
  // own init code and a salt from its caller can only ever deploy a correct hook
  const wrongSalt = await (async () => {
    const initCode = ethers.concat([A.hook.bytecode, coder.encode(["address", "address", "address", "address", "uint256"], [PM.target, L.token.target, weth.target, L.launch.target, DAY])]);
    const h = ethers.keccak256(initCode);
    let salt = 0n, addr;
    for (;; salt++) { addr = ethers.getCreate2Address(C2.target, ethers.toBeHex(salt, 32), h); if ((BigInt(addr) & 0x3fffn) !== HOOK_FLAGS) break; }
    // the deployer passes the constructor's revert on, so the refusal and the address it names come from this deploy
    let r = null, named = null;
    try { await tx(C2.deploy(ethers.toBeHex(salt, 32), initCode)); } catch (e) {
      r = revertName(e);
      try { named = ethers.getAddress(libIface.parseError(revertData(e)).args[0]); } catch {}
    }
    return { addr, bits: "0x" + (BigInt(addr) & 0x3fffn).toString(16), r, named, code: await provider.getCode(addr) };
  })();
  table("3g. A salt that misses the hook bits", [{ address: wrongSalt.addr, "last 14 bits": wrongSalt.bits, deploy: wrongSalt.r ? `refused: ${wrongSalt.r}` : "went through", "address in the refusal": wrongSalt.named ?? "none", "code there after": wrongSalt.code === "0x" ? "none" : "SOME" }]);
  check("3g", "a salt whose address misses the hook bits: the CREATE2 deploy is refused by the constructor at that address (HookAddressNotValid) and leaves no code there", wrongSalt.r === "HookAddressNotValid" && wrongSalt.named === wrongSalt.addr && wrongSalt.code === "0x", `${wrongSalt.bits}: ${wrongSalt.r} at ${wrongSalt.named}`);

  // D17's token before trading opens: what the open needs now that it burns nothing. A separate vault stand-in holds
  // the pool's WETH and tokens and opens the hook, as D17's liquidity vault makes the V2 pair today.
  const V2_PAIR = ethers.getAddress("0x" + "11".repeat(20)); // where D17Token's exception points today (the V2 pair)
  const preOpen = async (exceptions, tradingFirst) => {
    const token = await deploy(A.token, deployer);
    const gate = await deploy(A.launch, deployer); // D17Launch: its flag is what the token reads as trading open
    const vault = await deploy(A.launch, deployer); // D17's liquidity vault: holds the pool's WETH and tokens, opens the hook
    await tx(token.configureTradingGate(gate.target));
    const { hook } = await deployHook(token.target, vault.target);
    await tx(vault.setHook(hook.target));
    for (const [f, t] of exceptions(vault.target, hook.target)) await tx(token.configurePoolException(f, t));
    await tx(token.mint(vault.target, POOL));
    await tx(token.mint(gate.target, SOLD + CREATOR));
    await tx(token.mint(DEAD, DEAD_TOKENS));
    await tx(token.closeMinting());
    const W = (((SOLD * P) / E18) * 93n) / 100n;
    await tx(weth.deposit({ value: W }));
    await tx(weth.transfer(vault.target, W));
    const supply0 = await token.totalSupply();
    if (tradingFirst) await tx(gate.openTrading());
    const steps = [
      ["the vault hands the pool's tokens to the hook", () => vault.exec(token.target, token.interface.encodeFunctionData("transfer", [hook.target, POOL]))],
      ["the vault hands the pool's WETH to the hook", () => vault.exec(weth.target, weth.interface.encodeFunctionData("transfer", [hook.target, W]))],
      ["the vault calls open, the hook sends the tokens into Uniswap's PoolManager", () => vault.exec(hook.target, hook.interface.encodeFunctionData("open", []))]
    ];
    let failed = null, err = null;
    for (const [name, fn] of steps) { const e = await reverts(fn); if (e) { failed = name; err = e; break; } }
    if (!failed && !tradingFirst) await tx(gate.openTrading()); // D17Launch.markLiquidityPoolCreated
    const opened = await hook.opened();
    return { failed, err, opened, supply0, supply1: await token.totalSupply(), pt: opened ? await hook.poolTokens() : 0n };
  };
  const cases = [
    ["D17's order (the pool, then trading counted open); the exception as today: the vault to the V2 pair", (v) => [[v, V2_PAIR]], false],
    ["D17's order; the exception moved to the vault sending to the hook", (v, h) => [[v, h]], false],
    ["D17's order; the exception lets through the vault to the hook and the hook to Uniswap's PoolManager", (v, h) => [[v, h], [h, PM.target]], false],
    ["no exception; the launch counts trading as open first (in D17, the same transaction)", () => [], true]
  ];
  const preRows = [], pre = [];
  for (const [name, ex, first] of cases) {
    const r = await preOpen(ex, first);
    pre.push(r);
    preRows.push({ case: name, result: r.opened ? "opened" : `refused: ${r.failed}: ${r.err}`, "supply before / after": `${mtok(r.supply0)} / ${mtok(r.supply1)}`, "pool tokens": mtok(r.pt, 4) });
  }
  table("3g. D17's token before trading opens: what the open needs (it burns nothing)", preRows);
  check("3g", "D17's token as today refuses the moves the open makes (TRADING_CLOSED), first the handover, then the send into Uniswap", pre[0].err === "TRADING_CLOSED" && pre[0].failed.startsWith("the vault hands the pool's tokens") && pre[1].err === "TRADING_CLOSED" && pre[1].failed.startsWith("the vault calls open"), `${pre[0].err}, ${pre[1].err}`);
  check("3g", "with the exception on the open's two moves, or trading counted open first, it opens with all 45M and the supply unchanged", pre[2].opened && pre[3].opened && pre.slice(2).every((r) => r.supply0 === r.supply1 && absn(r.pt - POOL) <= 10n ** 3n));
  results.tests["3g_open"] = { rows, freeTake, deadRuns, afterPushUp: upRows, dumps, refusals: { o1, o2, o3, o4, o5 }, wrongSalt, preOpen: preRows };
}

// =====================================================================================================================
// 3h. Fuzz
// =====================================================================================================================
if (want("fuzz")) {
  const tf = Date.now();
  const F = await deploy(A.fuzz, deployer, PM.target);
  const actors = await F.actorList();
  const rnd = mulberry32(2026);
  let lives = 0, belowShareLives = 0;
  const leftLives = [];
  for (let life = 0; life < FUZZ_LIVES; life++) {
    const sold = BigInt(20 + Math.floor(rnd() * 41)) * M;
    const alloc = BigInt(20 + Math.floor(rnd() * 41)) * M;
    const creator = BigInt(Math.floor(rnd() * 11)) * M;
    const dead = BigInt(Math.floor(rnd() * 11)) * M;
    const raise = (sold * P) / E18;
    const W = (raise * 93n) / 100n;
    // every fourth life D17 hands over only what the ETH buys at the price paid; the others open as D17 does today
    const give = life % 4 === 2 && (W * E18) / P < alloc ? (W * E18) / P : alloc;
    const token = await deploy(A.token, deployer);
    const launch = await deploy(A.launch, deployer);
    await tx(token.configureTradingGate(launch.target));
    const { hook } = await deployHook(token.target, launch.target);
    await tx(launch.setHook(hook.target));
    await tx(token.configurePoolException(hook.target, PM.target));
    await tx(token.mint(hook.target, give));
    if (dead) await tx(token.mint(DEAD, dead));
    // the holders' tokens, split at random across the six actors
    const w = actors.map(() => 1 + Math.floor(rnd() * 100));
    const tw = w.reduce((a, b) => a + b, 0);
    let given = 0n;
    for (let i = 0; i < actors.length; i++) {
      const q = i === actors.length - 1 ? sold + creator - given : ((sold + creator) * BigInt(w[i])) / BigInt(tw);
      given += q;
      await tx(token.mint(actors[i], q));
      await provider.send("hardhat_setBalance", [actors[i], ethers.toQuantity(1000n * E18)]);
    }
    if (life % 2 === 0) { await tx(weth.deposit({ value: W })); await tx(weth.transfer(hook.target, W)); await tx(launch.openPool()); }
    else await tx(launch.openPool({ value: W })); // the pool's ETH sent as ETH
    if (give > sold + creator) belowShareLives++; // more pool tokens than holders' tokens: the price opens below the share
    await timeTo((await hook.openedAt()) + DAY); // the day burns wait for, skipped
    await tx(F.begin(hook.target, BigInt(life + 1) * 7919n, { gasLimit: TX_GAS }));
    for (let k = 0; k < FUZZ_STEPS; k += FUZZ_CHUNK) await tx(F.steps(Math.min(FUZZ_CHUNK, FUZZ_STEPS - k), { gasLimit: TX_GAS }));
    await tx(F.finish({ gasLimit: TX_GAS }));
    const endPos = await hook.position();
    if (endPos[0] !== 0n) leftLives.push(`life ${life}: liquidity ${endPos[0]}, ${endPos[1]} wei, ${endPos[2]} token units`);
    lives++;
  }
  const c = (await F.counters()).map((x) => BigInt(x));
  const best = BigInt(await F.roundTripBest());
  const fuzzSeconds = (Date.now() - tf) / 1000;
  const names = ["actions", "buys", "sells", "burns", "outside burns", "dead sends", "transfers", "LP adds", "LP removes", "round trips", "refused (no funds, too big)", "burns paying exactly the share (E x amount / S)", "most a burn paid under it (wei)", "payouts over the share or >2 wei under", "burns that moved the price", "actions that lowered another holder's share", "most all others gained from one burn (wei, rounding)", "round trips that gained (price at or above the share at their start)", "round trips checked (the price at or above the share)", "round trips that started with the price below the share", "LP changes that moved the hook's share", "most ETH left after everyone burned (wei)", "lives ending with hook liquidity", "lives", "most holders' tokens left (token units, Uniswap's rounding dust)", "burns at the end", "most a round trip made from below the share (part of the pool's ETH, 1e18 = all)", "swap-only round trips", "burns made while the price was below the share", "lives whose pool opened with more pool tokens than holders' tokens", "round trips from below the share that gained"];
  const belowShareGainMax = ratio(c[26], E18);
  const frows = names.map((n, i) => ({ counter: n, value: i === 26 ? `${c[i]} (${pct(belowShareGainMax)} of the pool's ETH)` : String(c[i]) }));
  frows.push({ counter: "best checked round trip against its baseline (wei)", value: String(best) });
  table(`3h. Fuzz: ${lives} lives x ${FUZZ_STEPS} actions on real Uniswap V4, each after the day burns wait for (${fuzzSeconds.toFixed(0)} s)`, frows);
  check("3h", "fuzz: every burn paid as worked out (never over the share, at most 2 wei under) and never moved the price", c[13] === 0n && c[14] === 0n && c[12] <= 2n, `${c[11]} of ${c[3]} exact`);
  check("3h", "fuzz: no burn, outside burn, dead send, transfer or LP change lowered anyone else's share", c[15] === 0n && c[20] === 0n);
  check("3h", "fuzz: no round trip gained (swap-only always; with burns when the price started at or above the share)", c[17] === 0n && best <= 2n, `best ${best} wei over ${c[18]} checked`);
  check("3h", "fuzz: every pool emptied when every holder burned, including those that opened with more pool tokens than holders' tokens (0 liquidity, at most dust ETH)", c[22] === 0n && c[21] <= 10n && c[29] === BigInt(belowShareLives), `${lives} lives (${c[29]} with more pool tokens), most left ${c[21]} wei`);
  results.tests["3h_fuzz"] = { lives, poolHeavyLives: belowShareLives, steps: FUZZ_STEPS, seconds: fuzzSeconds, belowShareGainMaxOfPool: belowShareGainMax, belowShareRoundTrips: c[19], belowShareGained: c[30], mostEthLeftWei: c[21], endingWithLiquidity: c[22], counters: Object.fromEntries(names.map((n, i) => [n, c[i]])), roundTripBest: best };

  // an outsider alone: starts with no tokens, then 1 to 8 random buys (0.1% to 200% of the pool's ETH), sales and burns
  // of what it holds, then burns the rest; each run undone afterwards
  const tl = Date.now();
  const lone = await F.lone();
  await provider.send("hardhat_setBalance", [lone, ethers.toQuantity(10n ** 27n)]);
  const LONE_RUNS = Number(process.env.LONE_RUNS || 200);
  // the price at or above the share: the default split right after burns open and after a push up, 40/60 after a push up
  // and once its price has reached the share (after the best buy and burn). Then, measured only: 40/60 and 20/80 right
  // after burns open, nobody having bought first (their price below the share)
  const loneCases = [
    ["45/45/5/5 right after burns open", {}, 0n, true],
    ["45/45/5/5 after a buy of 50% of the pool's ETH", {}, 2n, true],
    ["40/60 after a buy of 50% of the pool's ETH", HEAVY, 2n, true],
    ["40/60 once its price has reached the share (after the best buy and burn)", HEAVY, "take", true],
    ["40/60 right after burns open, nobody having bought first", HEAVY, 0n, false],
    ["20/80 right after burns open, nobody having bought first", HEAVIER, 0n, false]
  ];
  const loneRows = [];
  const loneMeasured = {};
  let loneGainedAll = 0n, loneDownAll = 0n, loneRunsAll = 0n, loneRefusedAll = 0n, loneChecked = 0;
  for (const [ci, [name, opts, pushUp, checked]] of loneCases.entries()) {
    const X = await newLaunch(opts);
    if (pushUp === "take") await bestBuyBurn(X, outsider);
    else if (pushUp) await buyIn(X, buyer, X.start.e / pushUp);
    const s = await st(X);
    await tx(F.loneReset());
    for (let k = 0; k < LONE_RUNS; k += 8) await tx(F.lonely(X.hook.target, Math.min(8, LONE_RUNS - k), BigInt(ci * 100000 + k), { gasLimit: TX_GAS }));
    const [runs, refused, acts, gained, bestGain, down] = await Promise.all([F.loneRuns(), F.loneRefused(), F.loneActions(), F.loneGained(), F.loneBest(), F.loneOthersDown()]);
    if (checked) { loneGainedAll += gained; loneDownAll += down; loneRunsAll += runs; loneRefusedAll += refused; loneChecked++; }
    else loneMeasured[name] = { runs, gained, bestOfPool: ratio(bestGain < 0n ? 0n : bestGain, s.e), down, bestGain };
    if (!checked) { const w = (await bestBuySize(X)).worked; loneMeasured[name].bestBuyBurn = w; loneMeasured[name].bestBuyBurnOfPool = ratio(w, s.e); }
    loneRows.push({ case: name, "price, share (of what was paid)": `${pct(s.price / ratio(P, E18))}, ${pct(s.share / ratio(P, E18))}`, runs: String(runs), actions: String(acts), "runs that gained": String(gained), "best run (part of the pool's ETH)": `${bestGain < 0n ? "-" : ""}${pct(ratio(absn(bestGain), s.e), 6)}`, "runs after which other holders' burns pay less": String(down), "refused": String(refused), checked: checked ? "yes" : "measured (3l)" });
  }
  table(`3h. An outsider alone: random buys, sales and burns from no tokens (${((Date.now() - tl) / 1000).toFixed(0)} s)`, loneRows);
  check("3h", "an outsider alone never gains, and never leaves other holders' burns paying less, wherever the price is at or above the share (45/45/5/5 right after burns open and after a push up; 40/60 after a push up and once its price reaches the share)", loneGainedAll === 0n && loneDownAll === 0n && loneRunsAll >= BigInt(loneChecked * LONE_RUNS * 0.9), `${loneRunsAll} runs, ${loneRefusedAll} refused`);
  const loneBound = Object.values(loneMeasured);
  check("3h", "an outsider alone where the price opens below the share (40/60, 20/80 right after burns open): no random run takes more than the best single buy and burn", loneBound.length === 2 && loneBound.every((m) => m.bestGain <= m.bestBuyBurn + m.bestBuyBurn / 1000000n + 10n), Object.entries(loneMeasured).map(([k, m]) => `${k.split(" ")[0]} ${pct(m.bestOfPool, 4)} vs ${pct(m.bestBuyBurnOfPool, 4)}`).join("; "));
  results.tests["3h_outsider_alone"] = { rows: loneRows, measured: loneMeasured };
}

// =====================================================================================================================
// 3i. Powers
// =====================================================================================================================
if (want("powers")) {
  const L = await newLaunch();
  const fns = A.hook.abi.filter((x) => x.type === "function");
  const changing = fns.filter((x) => x.stateMutability === "nonpayable" || x.stateMutability === "payable");
  const prows = [
    ...changing.map((f) => ({ function: `${f.name}(${f.inputs.map((i) => i.type).join(",")})`, who: { open: "D17's liquidity vault only, once", burn: "any holder, for their own tokens", unlockCallback: "Uniswap's PoolManager only, inside the hook's own open or burn" }[f.name] ?? "?" })),
    { function: "beforeInitialize(...)", who: "pure: always refuses (Uniswap skips it for the hook's own open)" },
    { function: "receive()", who: "ETH from Uniswap's PoolManager or WETH only" }
  ];
  table("3i. Every function that can change anything", prows);
  const views = fns.filter((x) => x.stateMutability === "view" || x.stateMutability === "pure").map((x) => x.name);
  console.log(`  views: ${views.join(", ")}`);
  const adminish = fns.filter((x) => /owner|admin|set|withdraw|sweep|upgrade|pause|rescue|skim|transfer/i.test(x.name)).map((x) => x.name);
  check("3i", "only open (the vault, once), burn and Uniswap's callback change anything; no owner, admin, withdrawal, sweep or upgrade", changing.length === 3 && changing.every((f) => ["open", "burn", "unlockCallback"].includes(f.name)) && adminish.length === 0, changing.map((f) => f.name).join(", "));
  const code = ethers.getBytes(await provider.getCode(L.hook.target));
  const banned = { DELEGATECALL: 0xf4, CALLCODE: 0xf2, SELFDESTRUCT: 0xff, CREATE: 0xf0, CREATE2: 0xf5 };
  const present = [];
  for (let i = 0; i < code.length; i++) {
    const op = code[i];
    for (const [n, v] of Object.entries(banned)) if (op === v) present.push(`${n}@${i}`);
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  check("3i", "no DELEGATECALL, CALLCODE, SELFDESTRUCT, CREATE or CREATE2 in the deployed code", present.length === 0, present.join(", ") || "none");
  console.log(`  deployed code: ${code.length} bytes`);
  results.tests["3i_powers"] = { changing: prows, views, bytecodeBytes: code.length, bannedOpcodes: present };
}

// =====================================================================================================================
// 3j. Gas
// =====================================================================================================================
if (want("gas")) {
  const L = await newLaunch();
  const first = await burnH(L, groups[0], L.per);
  for (let i = 1; i < 10; i++) await burnH(L, groups[i], L.per);
  const last = await burnH(L, creatorEOA, CREATOR);
  const rows = [
    { what: "deploy the hook (CREATE2)", "this pool": String(L.deployGas), "hookless pool": "", difference: "" },
    { what: "open (unwrap, create the pool, add the position; D17's order: then trading counted open)", "this pool": String(L.openGas), "hookless pool": "", difference: "" },
    { what: "burn 4.5M (first)", "this pool": String(first.gas), "hookless pool": "", difference: "" },
    { what: "burn the last 5M (empties the position)", "this pool": String(last.gas), "hookless pool": "", difference: "" },
    ...gasRows
  ];
  table("3j. Gas (local: Uniswap's PoolManager built from npm with this prototype's compiler settings, not mainnet's bytecode)", rows);
  results.tests["3j_gas"] = rows;
}

// =====================================================================================================================
// 3k. Burns open a set time after the pool opens, chosen per launch (24 hours here; then 0 and 7 days); trading never
// waits
// =====================================================================================================================
if (want("lock")) {
  const L = await newLaunch({ skipLock: false });
  const at = L.openedAt + DAY;
  const GAS = { gasLimit: 1_000_000 }; // a set limit: each burn is mined at the block time set for it, not estimated first
  for (const g of groups.slice(0, 3)) await approve(L, g, L.hook);
  const lockRows = [];
  const show = (what, r, t) => lockRows.push({ when: what, "block time": t === null ? "" : `open + ${Number(t - L.openedAt)} s`, result: r === null ? "went through" : r.name ? `refused: ${r.name}${r.args?.length ? `(open + ${Number(r.args[0] - L.openedAt)} s)` : ""}` : r });
  const delay = await L.hook.burnDelay();
  // right after the open
  const r1 = await refusal(() => L.hook.connect(groups[0]).burn(L.per, 0n, GAS));
  const t1 = await latestTime();
  show("a holder burns right after the open", r1, t1);
  // quoteBurn still quotes
  const s = await st(L);
  const qb = await L.hook.quoteBurn(L.per);
  show("quoteBurn(4.5M) meanwhile", `${pct(ofPaid(qb, L.per), 4)} of the price paid (E x amount / S: ${qb === (s.e * L.per) / s.s ? "exact" : "DIFFERENT"})`, null);
  // trading meanwhile: a buy of 1% of the pool's ETH and its sale, exactly as V4Quoter quoted
  const trade = await within(async () => {
    const x = s.e / 100n;
    const q1 = await quote(L, true, true, x);
    const b = await buyIn(L, buyer, x);
    const q2 = await quote(L, false, true, b.tokens);
    const sl = await sellIn(L, buyer, b.tokens);
    return { ok: b.tokens === q1.v && sl.eth === q2.v && !!b.sw && !!sl.sw, t: await latestTime() };
  });
  show("a buy of 1% of the pool's ETH, then its sale", trade.ok ? "both went through, exactly as V4Quoter quoted" : "NOT as quoted", trade.t);
  // a buy and a burn in one transaction meanwhile
  const Fa = await deploy(A.actor, deployer, PM.target, attacker.address);
  await provider.send("hardhat_setBalance", [Fa.target, ethers.toQuantity(10n ** 22n)]);
  const oneTx = await within(async () => {
    const x = s.e / 5n;
    const q = (await quote(L, true, true, x)).v;
    return refusal(() => Fa.connect(attacker).multi([Fa.interface.encodeFunctionData("swap", [L.key, true, -x]), Fa.interface.encodeFunctionData("burnAt", [L.hook.target, L.token.target, q])]));
  });
  show("buy with 20% of the pool's ETH and burn what it bought, in one transaction", oneTx, null);
  // the second before burns open, the second they open, a week later
  await timeTo(at - 3600n); // an hour before, by evm_increaseTime
  await nextBlockAt(at - 1n);
  const r2 = await refusal(() => L.hook.connect(groups[0]).burn(L.per, 0n, GAS));
  const t2 = await latestTime();
  show("a holder burns one second before", r2, t2);
  await nextBlockAt(at);
  const b1 = await burnH(L, groups[0], L.per, 0n, GAS);
  const t3 = BigInt((await provider.getBlock(b1.rc.blockNumber)).timestamp);
  show("the same burn at exactly open + 24 h", `paid ${pct(ofPaid(b1.got, L.per), 4)} of the price paid, exactly as worked out: ${b1.got === b1.x.out ? "yes" : "NO"}`, t3);
  await timeTo(at + 7n * DAY);
  const b2 = await burnH(L, groups[1], L.per);
  const t4 = BigInt((await provider.getBlock(b2.rc.blockNumber)).timestamp);
  show("another holder a week later", `paid ${pct(ofPaid(b2.got, L.per), 4)}, exactly as worked out: ${b2.got === b2.x.out ? "yes" : "NO"}`, t4);
  // whoever opens a 40/60 pool buys and burns in the open's own transaction (D17's liquidity vault opens the pool for
  // any caller): refused, and the pool stays unopened
  const sameTx = await within(async () => {
    const Lt = await newLaunch({ ...HEAVY, open: false });
    const Ft = await deploy(A.actor, deployer, PM.target, Lt.launch.target);
    await provider.send("hardhat_setBalance", [Ft.target, ethers.toQuantity(10n ** 22n)]);
    const calls = [Ft.interface.encodeFunctionData("swap", [Lt.key, true, -(Lt.W / 5n)]), Ft.interface.encodeFunctionData("burnAt", [Lt.hook.target, Lt.token.target, 5n * M])];
    const r = await refusal(() => Lt.launch.openPoolThen(Ft.target, Ft.interface.encodeFunctionData("multi", [calls])));
    return { r, opened: await Lt.hook.opened() };
  });
  show("40/60: whoever opens the pool buys with 20% of its ETH and burns 5M in the open's own transaction", sameTx.r ? `refused: ${sameTx.r.name} (the whole transaction, the open with it)` : null, null);
  table(`3k. Burns open ${Number(delay) / 3600} hours after the pool opens (45/45/5/5; the 40/60 open at the end)`, lockRows);
  check("3k", "the open records its block's time; this launch's burnDelay is 24 hours and burnsOpenAt is open + 24 h", L.openedAt === L.openBlockTime && delay === DAY && (await L.hook.burnsOpenAt()) === at, `${L.openedAt}, ${delay} s`);
  check("3k", "right after the open a burn is refused: BurnsOpenLater(open + 24 h)", r1?.name === "BurnsOpenLater" && r1.args?.[0] === at && t1 < at, r1 && `${r1.name}(${r1.args?.[0]})`);
  check("3k", "while burns wait, quoteBurn quotes E x amount / S", qb === (s.e * L.per) / s.s && qb > 0n);
  check("3k", "while burns wait, trading works: a buy and a sale go through exactly as V4Quoter quoted", trade.ok && trade.t < at);
  check("3k", "while burns wait, a buy and a burn in one transaction are refused (BurnsOpenLater)", oneTx?.name === "BurnsOpenLater", oneTx?.name);
  check("3k", "one second before open + 24 h a burn is refused; at exactly open + 24 h it pays exactly as worked out (83.70%)", r2?.name === "BurnsOpenLater" && t2 === at - 1n && t3 === at && b1.got === b1.x.out && Math.abs(ofPaid(b1.got, L.per) - 0.837) < 1e-9, `${r2?.name} at open + ${t2 - L.openedAt} s; paid at open + ${t3 - L.openedAt} s`);
  check("3k", "a week later a burn still pays exactly as worked out", b2.got === b2.x.out && t4 >= at + 7n * DAY && Math.abs(ofPaid(b2.got, L.per) - 0.837) < 1e-9);
  check("3k", "40/60: opening the pool and buying and burning in the same transaction is refused (BurnsOpenLater); the pool stays unopened", sameTx.r?.name === "BurnsOpenLater" && !sameTx.opened, sameTx.r?.name);
  const rz = (r) => r && { name: r.name, time: r.args?.[0] ?? null };

  // the same rule with other delays, each set at deployment: 0 (burns open with the pool) and 7 days
  const delayRows = [];
  // a delay of 0: in the open's own transaction, a contract buys 1% of the pool's tokens (exact out) and burns them
  const L0 = await newLaunch({ delay: 0n, open: false });
  const F0 = await deploy(A.actor, deployer, PM.target, L0.launch.target);
  await provider.send("hardhat_setBalance", [F0.target, ethers.toQuantity(10n ** 22n)]);
  const q0 = L0.give / 100n;
  const f0e = await provider.getBalance(F0.target);
  const calls0 = [F0.interface.encodeFunctionData("swap", [L0.key, true, q0]), F0.interface.encodeFunctionData("burnAt", [L0.hook.target, L0.token.target, q0])];
  const rc0 = await tx(L0.launch.openPoolThen(F0.target, F0.interface.encodeFunctionData("multi", [calls0])));
  L0.openedAt = await L0.hook.openedAt();
  L0.openBlockTime = BigInt((await provider.getBlock(rc0.blockNumber)).timestamp);
  const ev0 = eventOf(rc0, L0.hook, "Burned");
  const f0back = (await provider.getBalance(F0.target)) - f0e;
  const d0 = { delay: await L0.hook.burnDelay(), opensAt: await L0.hook.burnsOpenAt(), opened: !!eventOf(rc0, L0.hook, "Opened"), burnedInOpen: !!ev0 && ev0.tokens === q0, paidInOpen: ev0 ? ev0.eth : 0n, back: f0back };
  const h0 = await burnH(L0, groups[1], L0.per); // a holder, the next block
  delayRows.push({ delay: "0", try: "in the open's own transaction, a contract buys 1% of the pool's tokens and burns them", result: d0.burnedInOpen ? `went through: the burn paid ${eth(d0.paidInOpen, 6)} ETH; the buy and burn ${d0.back >= 0n ? "gained" : "lost"} ${eth(absn(d0.back), 6)} ETH` : "NOT burned" });
  delayRows.push({ delay: "0", try: "a holder burns 4.5M the next block", result: `paid ${pct(ofPaid(h0.got, L0.per), 4)} of the price paid, exactly as worked out: ${h0.got === h0.x.out ? "yes" : "NO"}` });
  check("3k", "delay 0: burnsOpenAt is the open's own time; a buy and a burn in the open's own transaction go through; a holder's burn the next block pays exactly as worked out", d0.delay === 0n && d0.opensAt === L0.openedAt && L0.openedAt === L0.openBlockTime && d0.opened && d0.burnedInOpen && d0.paidInOpen > 0n && h0.got === h0.x.out && ofPaid(h0.got, L0.per) >= 0.837 - 1e-9, `${pct(ofPaid(h0.got, L0.per), 4)}`);

  // a delay of 7 days: still refused a day after the open and one second before the week is up; pays at the week
  const W7 = 7n * DAY;
  const L7 = await newLaunch({ delay: W7, skipLock: false });
  const at7 = L7.openedAt + W7;
  await approve(L7, groups[0], L7.hook);
  await timeTo(L7.openedAt + DAY);
  const r7a = await refusal(() => L7.hook.connect(groups[0]).burn(L7.per, 0n, GAS));
  const t7a = await latestTime();
  await timeTo(at7 - 3600n);
  await nextBlockAt(at7 - 1n);
  const r7b = await refusal(() => L7.hook.connect(groups[0]).burn(L7.per, 0n, GAS));
  const t7b = await latestTime();
  await nextBlockAt(at7);
  const b7 = await burnH(L7, groups[0], L7.per, 0n, GAS);
  const t7c = BigInt((await provider.getBlock(b7.rc.blockNumber)).timestamp);
  const d7 = { delay: await L7.hook.burnDelay(), opensAt: await L7.hook.burnsOpenAt() };
  const at7s = (r) => (r?.args?.length ? ` (burns open at open + ${Number(r.args[0] - L7.openedAt) / 86400} days)` : "");
  delayRows.push({ delay: "7 days", try: `a holder burns at open + ${t7a - L7.openedAt} s (a day and a second)`, result: r7a ? `refused: ${r7a.name}${at7s(r7a)}` : "went through" });
  delayRows.push({ delay: "7 days", try: "one second before open + 7 days", result: r7b ? `refused: ${r7b.name}${at7s(r7b)}` : "went through" });
  delayRows.push({ delay: "7 days", try: "at exactly open + 7 days", result: `paid ${pct(ofPaid(b7.got, L7.per), 4)} of the price paid, exactly as worked out: ${b7.got === b7.x.out ? "yes" : "NO"}` });
  check("3k", "delay 7 days: refused a day after the open and one second before the week is up (BurnsOpenLater(open + 7 days)); at exactly open + 7 days a burn pays exactly as worked out (83.70%)", d7.delay === W7 && d7.opensAt === at7 && r7a?.name === "BurnsOpenLater" && r7a.args?.[0] === at7 && t7a < at7 && r7b?.name === "BurnsOpenLater" && t7b === at7 - 1n && t7c === at7 && b7.got === b7.x.out && Math.abs(ofPaid(b7.got, L7.per) - 0.837) < 1e-9, `${r7a?.name}, ${r7b?.name}; paid at open + ${t7c - L7.openedAt} s`);

  // the delay is a constructor argument: part of the init code, so of the mined address
  const hashes = [DAY, 0n, W7].map((d) => hookInitCodeHash(A.hook.bytecode, PM.target, L.token.target, weth.target, L.launch.target, d));
  check("3k", "the delay is part of the hook's init code: the same token and vault with 24 hours, 0 and 7 days give three different init code hashes (three mined addresses)", new Set(hashes).size === 3);
  table("3k. The same rule with other delays, each set at deployment (45/45/5/5)", delayRows);
  results.tests["3k_lock"] = { delaySeconds: delay, openedAt: L.openedAt, rows: lockRows, firstRefusal: rz(r1), quote: qb, trade, oneTx: rz(oneTx), beforeRefusal: { at: t2, r: rz(r2) }, atOpen: { at: t3, got: b1.got, ofPaid: ofPaid(b1.got, L.per) }, weekLater: { at: t4, ofPaid: ofPaid(b2.got, L.per) }, sameTx: { r: rz(sameTx.r), opened: sameTx.opened }, delayZero: { ...d0, holderNextBlock: ofPaid(h0.got, L0.per) }, delaySevenDays: { ...d7, dayLater: rz(r7a), secondBefore: { at: t7b, r: rz(r7b) }, atWeek: { at: t7c, ofPaid: ofPaid(b7.got, L7.per) } }, delayRows };
}

// =====================================================================================================================
// 3l. Pools with more tokens than holders' tokens: what buying to burn takes once burns open
// =====================================================================================================================
if (want("heavy")) {
  const ofP = (x) => x / ratio(P, E18);
  const heavyRows = [];
  // the default split: tokens bought at the open, while burns wait, and burned once they open lose at every size
  const def = await within(async () => {
    const X = await newLaunch({ skipLock: false });
    const backs = [], lockedAtBuy = [];
    for (const f of BUY_SIZES) {
      const x = (X.start.e * f) / 10000n;
      const r = await within(async () => {
        const locked = (await latestTime()) < X.openedAt + DAY;
        const b = await buyIn(X, outsider, x);
        await skipLock(X);
        const br = await burnH(X, outsider, b.tokens);
        return { back: ratio(br.got, -b.eth), locked };
      });
      backs.push(r.back); lockedAtBuy.push(r.locked);
    }
    return { backs, lockedAtBuy, s0: X.start };
  });
  heavyRows.push({ case: "45/45/5/5: buy at the open, while burns wait; burn once they open (each size in turn)", "price, share at the open": `${pct(ofP(def.s0.price))}, ${pct(ofP(def.s0.share))}`, result: `back ${def.backs.map((x) => pct(x)).join(", ")} of the ETH spent (0.01% to 300% of the pool's ETH)`, "holders then": "" });
  check("3l", "45/45/5/5: tokens bought at the open, while burns wait, and burned once they open: loses at every size", def.backs.every((b) => b < 1) && def.lockedAtBuy.every(Boolean), `best ${pct(Math.max(...def.backs), 3)} back`);

  // 40/60, bought at the open (best size, from quotes), held through the day, burned once burns open
  const holdersBurn = async (X) => {
    const ps = [];
    let exact = true;
    for (const g of groups) { const b = await burnH(X, g, X.per); ps.push(ofPaid(b.got, X.per)); if (b.got !== b.x.out || b.post.sqrt !== b.pre.sqrt) exact = false; }
    return { ps, exact, end: await st(X) };
  };
  const held = await within(async () => {
    const X = await newLaunch({ ...HEAVY, skipLock: false });
    const size = await bestBuySize(X);
    const b = await buyIn(X, outsider, size.x);
    await approve(X, outsider, X.hook);
    const early = await refusal(() => X.hook.connect(outsider).burn(b.tokens, 0n));
    await skipLock(X);
    const r = await burnH(X, outsider, b.tokens);
    const after = await st(X);
    const afterTake = await bestBuyThenBurn(X, attacker);
    // then group 1 sells all its 4M; someone holding no tokens buys what it sold and burns it (best size)
    const dump = await within(async () => {
      const before = await st(X);
      const burnValue = expectBurn(before, X.per).out;
      const got = (await sellIn(X, groups[0], X.per)).eth;
      const mid = await st(X);
      const take = await bestBuyBurn(X, attacker);
      return { before, burnValue, got, mid, take };
    });
    const hb = await holdersBurn(X);
    return { s0: X.start, size, spent: -b.eth, got: r.got, gain: r.got + b.eth, exact: r.got === r.x.out, early, after, afterTake, dump, hb };
  });
  // 40/60 and 20/80, nobody having bought first: a buy and a burn in one transaction right after burns open (as a
  // flash loan would: the ETH comes back in the same transaction)
  const Fx = await deploy(A.actor, deployer, PM.target, attacker.address);
  await provider.send("hardhat_setBalance", [Fx.target, ethers.toQuantity(10n ** 24n)]);
  const flashTake = async (opts) => within(async () => {
    const X = await newLaunch(opts);
    const size = await bestBuySize(X);
    const e0 = await provider.getBalance(Fx.target);
    await tx(Fx.connect(attacker).multi([Fx.interface.encodeFunctionData("swap", [X.key, true, -size.x]), Fx.interface.encodeFunctionData("burnAt", [X.hook.target, X.token.target, size.got])]));
    const gain = (await provider.getBalance(Fx.target)) - e0;
    const left = await X.token.balanceOf(Fx.target);
    const after = await st(X);
    const afterTake = await bestBuyThenBurn(X, outsider);
    const hb = await holdersBurn(X);
    return { s0: X.start, size, gain, left, after, afterTake, hb, worked: size.worked, timeOk: (await latestTime()) >= X.openedAt + DAY };
  });
  const flash = await flashTake(HEAVY);
  const flash2 = await flashTake(HEAVIER);

  // a delay of 0: whoever opens the 40/60 pool (D17's liquidity vault opens it for any caller) buys the same size and
  // burns it in the open's own transaction
  const zeroOpen = await within(async () => {
    const Lz = await newLaunch({ ...HEAVY, delay: 0n, open: false });
    const Fz = await deploy(A.actor, deployer, PM.target, Lz.launch.target);
    await provider.send("hardhat_setBalance", [Fz.target, ethers.toQuantity(10n ** 24n)]);
    const e0 = await provider.getBalance(Fz.target);
    const calls = [Fz.interface.encodeFunctionData("swap", [Lz.key, true, flash.size.got]), Fz.interface.encodeFunctionData("burnAt", [Lz.hook.target, Lz.token.target, flash.size.got])];
    const rc = await tx(Lz.launch.openPoolThen(Fz.target, Fz.interface.encodeFunctionData("multi", [calls])));
    const opened = eventOf(rc, Lz.hook, "Opened");
    return { gain: (await provider.getBalance(Fz.target)) - e0, left: await Lz.token.balanceOf(Fz.target), poolEth: opened ? opened.eth : 0n, burned: !!eventOf(rc, Lz.hook, "Burned") };
  });

  // 40/60 right after burns open, nobody having bought: group 1 sells all its 4M on Uniswap, below the share; then the
  // best buy and burn. Against what the sellers gave up against burning plus the take with no sale (flash), and the other
  // holders against before the sale and against where the take leaves them with no sale
  const dumpOpen = await within(async () => {
    const X = await newLaunch(HEAVY);
    const before = await st(X);
    const burnValue = expectBurn(before, X.per).out;
    const got = (await sellIn(X, groups[0], X.per)).eth;
    const mid = await st(X);
    const take = await bestBuyBurn(X, attacker);
    return { before, burnValue, got, mid, take };
  });
  const dOpenGave = dumpOpen.burnValue - dumpOpen.got;

  // a holder sells part on Uniswap, buys it back, then burns everything, against simply burning it all (right after
  // burns open)
  const sbbRows = [];
  const sbb = {};
  for (const [split, opts] of [["45/45/5/5", {}], ["40/60", HEAVY]]) {
    const X = await newLaunch(opts);
    const h = X.per;
    const straight = await within(async () => (await burnH(X, groups[0], h)).got);
    for (const f of [20n, 50n, 90n]) {
      const got = await within(async () => {
        const q = (h * f) / 100n;
        const a = await sellIn(X, groups[0], q);
        const b = await buyOut(X, groups[0], q);
        const c = await burnH(X, groups[0], h);
        return a.eth + b.eth + c.got;
      });
      sbb[`${split}, ${f}%`] = { got, straight, against: ratio(got, straight) - 1 };
      sbbRows.push({ split, holding: mtok(h), "sells first, then buys back": `${f}%`, "then burns all": `${eth(got, 6)} ETH`, "against simply burning": `${got >= straight ? "+" : ""}${eth(got - straight, 6)} ETH (${pct(ratio(got, straight) - 1, 3)})` });
    }
  }

  // worked out (not run): the same best buy and burn on the pool's opening ETH and tokens at other pool fees, as a
  // constant-product pool (a full-range position is one)
  const modelTake = (s0, fee) => {
    const E = Number(s0.e) / 1e18, T = Number(s0.pt) / 1e18, S = Number(s0.s) / 1e18;
    let best = { g: -Infinity, x: 0 };
    for (let k = 1; k <= 20000; k++) { const x = (k / 10000) * E; const xin = x * (1 - fee); const got = (T * xin) / (E + xin); const g = ((E + x) * got) / (S + got) - x; if (g > best.g) best = { g, x, share: (E + x) / (S + got) }; }
    return { gainOfPool: best.g / E, spendOfPool: best.x / E, holdersAfter: best.share / (Number(P) / 1e18), onAMillionDollarPool: Math.round((best.g / E) * 1e6) };
  };
  const fees = {};
  for (const f of [0.003, 0.01, 0.03]) fees[`${(f * 100).toFixed(1)}%`] = modelTake(held.s0, f);
  const fees2 = { "0.3%": modelTake(flash2.s0, 0.003) };

  const gOf = (r) => ratio(r.gain, r.s0.e);
  heavyRows.push({ case: "40/60: buy at the open (best size), hold through the day, burn once burns open", "price, share at the open": `${pct(ofP(held.s0.price))}, ${pct(ofP(held.s0.share))}`, result: `burning at once refused (${held.early?.name}); spends ${pct(ratio(held.spent, held.s0.e))} of the pool's ETH, takes ${pct(gOf(held))} of it`, "holders then": `${pct(Math.min(...held.hb.ps), 4)} each; ${held.hb.end.e} wei left` });
  heavyRows.push({ case: "40/60: nobody bought first; buy and burn in one transaction right after burns open", "price, share at the open": `${pct(ofP(flash.s0.price))}, ${pct(ofP(flash.s0.share))}`, result: `spends ${pct(ratio(flash.size.x, flash.s0.e))} of the pool's ETH, takes ${pct(gOf(flash))} of it`, "holders then": `${pct(Math.min(...flash.hb.ps), 4)} each; ${flash.hb.end.e} wei left` });
  heavyRows.push({ case: "20/80: the same", "price, share at the open": `${pct(ofP(flash2.s0.price))}, ${pct(ofP(flash2.s0.share))}`, result: `spends ${pct(ratio(flash2.size.x, flash2.s0.e))} of the pool's ETH, takes ${pct(gOf(flash2))} of it`, "holders then": `${pct(Math.min(...flash2.hb.ps), 4)} each; ${flash2.hb.end.e} wei left` });
  heavyRows.push({ case: "40/60 after the take: buy then burn at each size", "price, share at the open": `now ${pct(ofP(held.after.price), 3)}, ${pct(ofP(held.after.share), 3)}`, result: `back ${held.afterTake.backs.map((x) => pct(x)).join(", ")}`, "holders then": "" });
  heavyRows.push({ case: "20/80 after the take: buy then burn at each size", "price, share at the open": `now ${pct(ofP(flash2.after.price), 3)}, ${pct(ofP(flash2.after.share), 3)}`, result: `back ${flash2.afterTake.backs.map((x) => pct(x)).join(", ")}`, "holders then": "" });
  const d = held.dump, dGave = d.burnValue - d.got;
  heavyRows.push({ case: "40/60 after the take: group 1 sells all its 4M; the best buy and burn after it", "price, share at the open": `${pct(ofP(d.before.price), 3)} -> ${pct(ofP(d.mid.price), 3)}`, result: `the sellers gave up ${eth(dGave, 6)} ETH against burning; the buy and burn takes ${pct(ratio(d.take.gain, dGave))} of it`, "holders then": `a burn pays ${pct(ofP(d.before.value), 3)} before, ${pct(ofP(d.take.post.value), 3)} after` });
  heavyRows.push({ case: "40/60 with a burn delay of 0: whoever opens the pool buys the same size and burns in the open's own transaction", "price, share at the open": `${pct(ofP(flash.s0.price))}, ${pct(ofP(flash.s0.share))}`, result: `takes ${pct(ratio(zeroOpen.gain, zeroOpen.poolEth))} of the pool's ETH`, "holders then": "" });
  heavyRows.push({ case: "40/60 right after burns open, nobody bought: group 1 sells all its 4M; the best buy and burn after it", "price, share at the open": `${pct(ofP(dumpOpen.before.price), 3)} -> ${pct(ofP(dumpOpen.mid.price), 3)}`, result: `the sellers got ${pct(ratio(dumpOpen.got, (HEAVY.sold / 10n * P) / E18))} of what they paid, a burn paid ${pct(ratio(dumpOpen.burnValue, (HEAVY.sold / 10n * P) / E18))}: they gave up ${eth(dOpenGave, 6)} ETH; the buy and burn takes ${eth(dumpOpen.take.gain, 6)} ETH (${pct(ratio(dumpOpen.take.gain, dumpOpen.mid.e))} of the pool's ETH), against ${eth(dOpenGave + flash.gain, 6)} given up plus the take with no sale`, "holders then": `a burn pays ${pct(ofP(dumpOpen.before.value), 3)} before the sale, ${pct(ofP(dumpOpen.take.post.value), 3)} after; ${pct(ofP(flash.after.value), 3)} after the take with no sale` });
  table("3l. Buying to burn, once burns open, where the pool opens with more tokens than holders (40/60, 20/80); the default split for contrast", heavyRows);
  table("3l. Sell part on Uniswap, buy it back, then burn everything, against simply burning (right after burns open)", sbbRows);
  table("3l. The same take worked out at other pool fees (not run: a constant-product pool on 40/60's opening ETH and tokens)", Object.entries(fees).map(([f, m]) => ({ "pool fee": f, "best buy (of the pool's ETH)": pct(m.spendOfPool), "take (of the pool's ETH)": pct(m.gainOfPool), "on a $1M pool": `$${m.onAMillionDollarPool.toLocaleString("en-US")}`, "holders then (of what they paid)": pct(m.holdersAfter) })));

  check("3l", "40/60: bought at the open, burning at once is refused; held through the day and burned once burns open, it takes what the quotes at the open worked out (the take)", held.early?.name === "BurnsOpenLater" && held.exact && held.gain > 0n && absn(held.gain - held.size.worked) <= 10n, `${pct(gOf(held), 4)} of the pool's ETH`);
  check("3l", "40/60: with nobody buying first, a buy and burn in one transaction right after burns open takes the same", flash.timeOk && flash.left === 0n && flash.gain > 0n && Math.abs(gOf(flash) / gOf(held) - 1) < 1e-6, `${pct(gOf(flash), 4)} vs ${pct(gOf(held), 4)}`);
  check("3l", "40/60: after the take, holders' burns pay the share left (every burn as worked out) and the pool empties", held.hb.exact && held.hb.ps.every((p) => Math.abs(p - held.hb.ps[0]) < 1e-9) && held.hb.end.e <= 10n && held.hb.end.liq === 0n && flash.hb.end.e <= 10n && flash.hb.end.liq === 0n, `${pct(held.hb.ps[0], 4)} each, against ${pct(ofP(held.s0.share))} had they burned first`);
  check("3l", "40/60 and 20/80: once the take has brought the price to the share, buying to burn loses at every size", held.afterTake.back < 1 && flash.afterTake.back < 1 && flash2.afterTake.back < 1, `best ${pct(held.afterTake.back, 3)}, ${pct(flash2.afterTake.back, 3)} back`);
  check("3l", "40/60 after the take: a dump then gives a buy and burn less than the sellers gave up against burning, and leaves everyone else at least where they were", dGave > 0n && d.take.exact && d.take.gain < dGave && d.take.post.value >= d.before.value * (1 - 1e-12), `${pct(ratio(d.take.gain, dGave))} of it`);
  check("3l", "40/60 with a burn delay of 0: whoever opens the pool takes the same in the open's own transaction", zeroOpen.burned && zeroOpen.left === 0n && zeroOpen.gain > 0n && Math.abs(Number(zeroOpen.gain) / Number(flash.gain) - 1) < 1e-6, `${pct(ratio(zeroOpen.gain, zeroOpen.poolEth), 4)} vs ${pct(gOf(flash), 4)}`);
  check("3l", "40/60 right after burns open: after holders sell below the share, a buy and burn takes less than what they gave up plus the take with no sale; the other holders end above where that take leaves them", dOpenGave > 0n && dumpOpen.take.exact && dumpOpen.take.gain > 0n && dumpOpen.take.gain < dOpenGave + flash.gain && dumpOpen.take.post.value >= flash.after.value * (1 - 1e-12), `${eth(dumpOpen.take.gain, 6)} < ${eth(dOpenGave + flash.gain, 6)} ETH; ${pct(ofP(dumpOpen.take.post.value), 4)} vs ${pct(ofP(flash.after.value), 4)}`);
  check("3l", "selling part on Uniswap, buying it back and burning everything never beats simply burning (45/45/5/5 and 40/60, 20%, 50%, 90%)", Object.values(sbb).every((r) => r.got < r.straight), Object.entries(sbb).map(([k, r]) => `${k} ${pct(r.against, 3)}`).join("; "));
  check("3l", "the constant-product working matches the run at the pool's 0.3% fee (to 0.01% of the pool's ETH)", Math.abs(fees["0.3%"].gainOfPool - gOf(held)) < 1e-4 && Math.abs(fees2["0.3%"].gainOfPool - gOf(flash2)) < 1e-4, `${pct(fees["0.3%"].gainOfPool, 4)} vs ${pct(gOf(held), 4)}; 20/80 ${pct(fees2["0.3%"].gainOfPool, 4)} vs ${pct(gOf(flash2), 4)}`);
  const pack = (r) => ({ priceAtOpen: ofP(r.s0.price), shareAtOpen: ofP(r.s0.share), spentOfPool: ratio(r.size.x, r.s0.e), gain: r.gain, gainOfPool: gOf(r), onAMillionDollarPool: Math.round(gOf(r) * 1e6), holdersThen: r.hb.ps, holdersThenEach: r.hb.ps[0], leftWei: r.hb.end.e, afterTake: { price: ofP(r.after.price), share: ofP(r.after.share), backs: r.afterTake.backs, best: r.afterTake.back } });
  results.tests["3l_heavy"] = { defaultBoughtInLock: { backs: def.backs, best: Math.max(...def.backs) }, heavyHeld: { ...pack(held), early: held.early?.name }, heavyFlash: pack(flash), heavier: pack(flash2), dumpAfterTake: { sellersGot: ratio(d.got, ((HEAVY.sold / 10n) * P) / E18), burnBefore: ratio(d.burnValue, ((HEAVY.sold / 10n) * P) / E18), gaveUp: dGave, gainOfGaveUp: ratio(d.take.gain, dGave), othersBefore: ofP(d.before.value), othersAfter: ofP(d.take.post.value) }, workedOutFees: fees, workedOutHeavier: fees2, zeroDelayOpener: { gain: zeroOpen.gain, gainOfPool: ratio(zeroOpen.gain, zeroOpen.poolEth), onAMillionDollarPool: Math.round(ratio(zeroOpen.gain, zeroOpen.poolEth) * 1e6) }, dumpAtOpen: { sellersGot: ratio(dumpOpen.got, (HEAVY.sold / 10n * P) / E18), burnBefore: ratio(dumpOpen.burnValue, (HEAVY.sold / 10n * P) / E18), gaveUp: dOpenGave, takeAfter: dumpOpen.take.gain, takeAfterOfPool: ratio(dumpOpen.take.gain, dumpOpen.mid.e), takeWithoutSale: flash.gain, gainOfGaveUpPlusTake: ratio(dumpOpen.take.gain, dOpenGave + flash.gain), othersBefore: ofP(dumpOpen.before.value), othersAfter: ofP(dumpOpen.take.post.value), othersAfterTakeWithoutSale: ofP(flash.after.value) }, sellBuyBackBurn: sbb, sellBuyBackRows: sbbRows, rows: heavyRows };
}

// =====================================================================================================================
// 3m. Burn, buy tokens with all the ETH the burn paid, burn those, and again: against one plain burn (right after burns
// open). Each round spends exactly what the last burn paid, so what the holder holds after a round is that round's burn.
// The default split must lose every round; where the pool opens below the share (40/60) the loop may take the known
// opening discount, never more than the best single buy and burn from the same state, and each round must return less
// of what it put in than the round before.
// =====================================================================================================================
if (want("loop")) {
  const ofP = (x) => x / ratio(P, E18);
  const ROUNDS = 10;
  const loopRows = [];
  const loops = {};
  for (const [split, opts] of [["45/45/5/5", {}], ["40/60", HEAVY]]) {
    const X = await newLaunch(opts);
    for (const [hname, h] of [["one group", X.per], ["a tenth of a group", X.per / 10n]]) {
      const r = await within(async () => {
        const first = await burnH(X, groups[0], h); // round 1: the plain burn
        const after = await st(X);
        const take = await bestBuySize(X); // the best single buy and burn from here (quotes only, nothing run)
        const pays = [first.got];
        let exact = first.got === first.x.out && first.post.sqrt === first.pre.sqrt, spentExact = true;
        for (let k = 1; k < ROUNDS; k++) {
          const e = pays[k - 1];
          const b = await buyIn(X, groups[0], e);
          if (-b.eth !== e) spentExact = false;
          const br = await burnH(X, groups[0], b.tokens);
          if (br.got !== br.x.out || br.post.sqrt !== br.pre.sqrt) exact = false;
          pays.push(br.got);
        }
        return { pays, exact, spentExact, after, take, end: await st(X) };
      });
      const plain = r.pays[0];
      const rets = r.pays.slice(1).map((p, i) => ratio(p, r.pays[i])); // what each round returned of what it put in
      const best = r.pays.reduce((a, b) => (b > a ? b : a), 0n);
      const bestGain = best - plain;
      const takeGain = r.take.worked > 0n ? r.take.worked : 0n;
      const retsFall = rets.every((x, i) => i === 0 || x <= rets[i - 1] + 1e-12);
      const firstUnder = rets.findIndex((x) => x < 1);
      const paysFallAfter = firstUnder >= 0 && r.pays.slice(firstUnder + 1).every((p, i) => p < r.pays[firstUnder + i]);
      const id = `${split}, ${hname}`;
      loops[id] = { holding: h, plain, plainOfPaid: ofPaid(plain, h), pays: r.pays, returns: rets, best, bestGain, bestGainOfPool: ratio(bestGain, r.after.e), take: takeGain, takeOfPool: ratio(takeGain, r.after.e), finalVsPlain: ratio(r.pays[ROUNDS - 1], plain), endPrice: ofP(r.end.price), endShare: ofP(r.end.share) };
      loopRows.push({ split, holding: mtok(h), "plain burn": `${eth(plain, 6)} ETH (${pct(ofPaid(plain, h))} of what it paid)`, "each round returns (of what it put in)": rets.map((x) => pct(x, 1)).join(", "), "most held, against the plain burn": `${bestGain > 0n ? "+" : ""}${eth(bestGain, 6)} ETH (${pct(ratio(bestGain, r.after.e), 3)} of the pool's ETH)`, "best single buy and burn from there": takeGain > 0n ? `${eth(takeGain, 6)} ETH (${pct(ratio(takeGain, r.after.e), 3)})` : "none", [`after ${ROUNDS} rounds`]: `${pct(ratio(r.pays[ROUNDS - 1], plain), 2)} of the plain burn; price ${pct(ofP(r.end.price), 2)}, share ${pct(ofP(r.end.share), 2)}` });
      check("3m", `${id}: burn, buy with all of it, burn, ${ROUNDS} rounds: every buy spent exactly the last burn's ETH; every burn paid as worked out and left the price where it was`, r.exact && r.spentExact);
      if (split === "45/45/5/5") {
        check("3m", `${id}: each round pays less than the last, and none beats the plain burn`, r.pays.slice(1).every((p, i) => p < r.pays[i]) && best === plain && retsFall, rets.map((x) => pct(x, 2)).join(" "));
      } else {
        check("3m", `${id}: never beats the plain burn by more than the best single buy and burn from the same state (the opening discount); each round returns less of what it put in than the one before; from the first round under 100% each pays less than the last; the price ends above the share`, bestGain <= takeGain + takeGain / 1000000n + 10n && retsFall && paysFallAfter && r.end.price >= r.end.share, `${pct(ratio(bestGain, r.after.e), 4)} vs ${pct(ratio(takeGain, r.after.e), 4)} of the pool's ETH; ${rets.map((x) => pct(x, 2)).join(" ")}`);
      }
    }
  }
  table(`3m. Burn, buy tokens with all the ETH it paid, burn them, and again (${ROUNDS} rounds, right after burns open)`, loopRows);
  results.tests["3m_loop"] = loops;
}

// read-only re-entry: what the hook's views read from inside a burn's ETH payout (a contract reading quoteBurn on chain
// at that moment). The tokens are burned before the payout, and the EVM moves the ETH before the holder's code runs, so
// the views must read exactly what they read once the burn is done.
if (want("gaming")) {
  const RA = art("contracts/test/PayoutReader.sol/PayoutReader.json");
  const L = await newLaunch();
  const RD = await deploy(RA, deployer, L.hook.target, L.token.target);
  const ro = await within(async () => {
    for (const g of groups.slice(0, 9)) await tx(L.token.connect(g).transfer(RD.target, L.per));
    const before = await L.hook.quoteBurn(L.per);
    const pre = await st(L);
    const x = expectBurn(pre, 9n * L.per);
    await tx(RD.burnAndRead(9n * L.per, L.per));
    const [inside, eInside, sInside] = await Promise.all([RD.quoteInside(), RD.poolEthInside(), RD.holdersInside()]);
    const after = await L.hook.quoteBurn(L.per);
    const post = await st(L);
    return { before, inside, after, eInside, sInside, pre, post, out: x.out };
  });
  table("3e. Read from inside a burn's ETH payout (a holder contract burns 40.5M, then reads the views as its ETH arrives)", [
    { view: "quoteBurn(4.5M)", before: `${pct(ofPaid(ro.before, L.per), 2)} of the price paid`, "inside the payout": `${pct(ofPaid(ro.inside, L.per), 2)} (${ro.inside === ro.after ? "the same as after, to the wei" : `${ro.inside - ro.after} wei off`})`, after: pct(ofPaid(ro.after, L.per), 2) },
    { view: "poolEth()", before: `${eth(ro.pre.e)} ETH`, "inside the payout": `${eth(ro.eInside)} ETH (${ro.eInside === ro.post.e ? `the ${eth(ro.out)} paid already gone` : `${ro.eInside - ro.post.e} wei more than after`})`, after: `${eth(ro.post.e)} ETH` },
    { view: "holders()", before: mtok(ro.pre.s), "inside the payout": mtok(ro.sInside), after: mtok(ro.post.s) }
  ]);
  check("3e", "a holder contract reading quoteBurn, poolEth and holders from inside its own burn's ETH payout sees exactly what they read once the burn is done", ro.inside === ro.after && ro.eInside === ro.post.e && ro.sInside === ro.post.s && ro.inside > 0n, `${ro.inside} / ${ro.after} wei`);
  results.tests["3e_payout_views"] = { burned: 9n * L.per, quoteBefore: ro.before, quoteInside: ro.inside, quoteAfter: ro.after, poolEthBefore: ro.pre.e, poolEthInside: ro.eInside, poolEthAfter: ro.post.e, holdersBefore: ro.pre.s, holdersInside: ro.sInside, holdersAfter: ro.post.s, insideOverReal: Number(ro.inside) / Number(ro.after) };

  // forced ETH (self-destruct: receive() cannot refuse it). Before the open it goes into the pool with the rest; after
  // the open it counts in the pool's ETH as a gift: the price stays, everyone's share rises, burns pay it exactly, and a
  // buy and burn takes only part of it, leaving everyone else above where they were before it
  const FS = art("contracts/test/Probe.sol/ForceSend.json");
  const force = async (to, value) => { const c = await new ethers.ContractFactory(FS.abi, FS.bytecode, deployer).deploy(to, { value }); await c.deploymentTransaction().wait(); };
  const Lb = await newLaunch({ open: false });
  const giftB = Lb.W / 10n;
  await force(Lb.hook.target, giftB);
  await openLaunch(Lb);
  const sb = Lb.start;
  const Lf = await newLaunch();
  const fr = await within(async () => {
    const a = await st(Lf);
    const gift = a.e / 5n; // 20% of the pool's ETH
    await force(Lf.hook.target, gift);
    const b = await st(Lf);
    const plain = await within(async () => burnH(Lf, groups[0], Lf.per));
    const take = await bestBuyBurn(Lf, outsider);
    const next = await burnH(Lf, groups[1], Lf.per);
    return { a, gift, b, plain, take, next };
  });
  const ofPf = (x) => x / ratio(P, E18);
  table("3e. Forced ETH (self-destruct), before and after the open (45/45/5/5)", [
    { when: `before the open: 10% of the pool's ETH`, result: `the open puts in ${eth(sb.e)} ETH (${eth(Lb.W)} handed over + ${eth(giftB)} forced) and ${mtok(sb.pt, 4)} tokens; price ${pct(ofPf(sb.price), 2)}, share ${pct(ofPf(sb.share), 2)}` },
    { when: "after the open: 20% of the pool's ETH", result: `pool ETH ${eth(fr.a.e)} -> ${eth(fr.b.e)}; price ${fr.b.sqrt === fr.a.sqrt ? "unchanged" : "MOVED"}; share ${pct(ofPf(fr.a.share), 2)} -> ${pct(ofPf(fr.b.share), 2)}; a 4.5M burn then pays ${pct(ofPaid(fr.plain.got, Lf.per), 2)}, exactly as worked out: ${fr.plain.got === fr.plain.x.out ? "yes" : "NO"}` },
    { when: "then the best buy and burn by someone holding no tokens", result: `gains ${eth(fr.take.gain, 6)} ETH (${pct(ratio(fr.take.gain, fr.gift), 2)} of the gift); the next 4.5M burn pays ${pct(ofPaid(fr.next.got, Lf.per), 2)} (${pct(ofPf(fr.a.share), 2)} before the gift)` }
  ]);
  check("3e", "forced ETH before the open goes into the pool with everything handed over, nothing refused or burned", absn(sb.e - (Lb.W + giftB)) <= 10n && absn(sb.pt - Lb.give) <= 10n ** 3n && sb.ts === Lb.supplyBeforeOpen, `${sb.e} vs ${Lb.W + giftB} wei`);
  check("3e", "forced ETH after the open is a gift: the price stays, holders' tokens stay, the pool's ETH rises by exactly the gift, the next burn pays the new share exactly", fr.b.sqrt === fr.a.sqrt && fr.b.s === fr.a.s && fr.b.e === fr.a.e + fr.gift && fr.plain.got === fr.plain.x.out && fr.b.share > fr.a.share);
  check("3e", "after a forced gift lifts the share above the price, a buy and burn takes less than the gift, and the next holder's burn still pays more than before the gift", fr.b.share > fr.b.price && fr.take.exact && fr.take.gain < fr.gift && fr.next.got === fr.next.x.out && fr.next.got * fr.a.s > fr.a.e * Lf.per, `${pct(ratio(fr.take.gain, fr.gift), 3)} of the gift`);
  results.tests["3e_forced_eth"] = { beforeOpen: { gift: giftB, poolEth: sb.e, handed: Lb.W, price: ofPf(sb.price), share: ofPf(sb.share) }, afterOpen: { gift: fr.gift, poolEthBefore: fr.a.e, poolEthAfter: fr.b.e, shareBefore: ofPf(fr.a.share), shareAfter: ofPf(fr.b.share), burnAfter: ofPaid(fr.plain.got, Lf.per), takeGain: fr.take.gain, takeOfGift: ratio(fr.take.gain, fr.gift), nextBurn: ofPaid(fr.next.got, Lf.per) } };
}

// a burn delay as large as there is (2^256 - 1): burnsOpenAt does not overflow, burns stay refused, trading still works
if (want("lock")) {
  const LH = await newLaunch({ delay: ethers.MaxUint256, skipLock: false });
  const opensAt = await LH.hook.burnsOpenAt();
  await timeTo(LH.openedAt + 365n * DAY);
  const rH = await refusal(() => LH.hook.connect(groups[0]).burn(LH.per, 0n, { gasLimit: 1_000_000 }));
  const bH = await within(async () => buyIn(LH, buyer, LH.start.e / 100n));
  const qH = await LH.hook.quoteBurn(LH.per);
  table("3k. A burn delay of 2^256 - 1", [
    { try: "burnsOpenAt()", result: opensAt === ethers.MaxUint256 ? "2^256 - 1 (the largest time there is)" : String(opensAt) },
    { try: "a holder burns a year after the open", result: rH ? `refused: ${rH.name}${rH.args?.length ? (rH.args[0] === ethers.MaxUint256 ? "(2^256 - 1)" : `(${rH.args[0]})`) : ""}` : "went through" },
    { try: "a buy of 1% of the pool's ETH meanwhile", result: bH.tokens > 0n ? `went through: ${mtok(bH.tokens, 4)} tokens` : "NOT" },
    { try: "quoteBurn(4.5M)", result: `${pct(ofPaid(qH, LH.per), 2)} of the price paid` }
  ]);
  check("3k", "a burn delay of 2^256 - 1: burnsOpenAt is 2^256 - 1 (no overflow), a burn a year later is refused with BurnsOpenLater(2^256 - 1), and trading still works", opensAt === ethers.MaxUint256 && rH?.name === "BurnsOpenLater" && rH.args?.[0] === ethers.MaxUint256 && bH.tokens > 0n && qH > 0n, `${rH?.name}`);
  results.tests["3k_huge_delay"] = { burnsOpenAt: opensAt, refusal: rH && { name: rH.name, time: rH.args?.[0] ?? null }, buyTokens: bH.tokens, quote: qH };
}

// =====================================================================================================================
// 3n. Invariants (proofs/invariants.py, INVARIANTS.md): z3's counterexamples run on the contract, the lifetime floor
// under random trading, and the proven bound on what buying to burn can take
// =====================================================================================================================
if (want("invariants")) {
  /// The first burn size up to `max` (from `who`'s balance) whose payout, worked out from the chain, satisfies `pred`.
  const findSize = async (X, who, pred, max) => {
    const pre = await st(X);
    const bal = await X.token.balanceOf(who.address);
    for (let q = 1n; q <= bal && q <= max; q++) if (pred(expectBurn(pre, q))) return q;
    return null;
  };

  // B6. A pool whose share per token unit is worth more than 1 wei (E > S: 930 wei per unit). A burn then pays more
  // than 2 wei under E x amount / S, as z3's counterexample says; still less than E/S + 2 wei under (B4), and no other
  // holder's share falls (B2). At D17's scale E > S would take over 1 ETH of pool ETH per whole token held.
  const L6 = await newLaunch({ sold: 1000n, alloc: 1000n, creator: 0n, dead: 0n, paid: 10n ** 21n });
  const q6 = await findSize(L6, groups[0], (x) => x.owed - x.out > 2n, 100n);
  const r6 = q6 === null ? null : await burnH(L6, groups[0], q6);
  check("3n", "B6 on chain: where a token unit's share is worth more than 1 wei (E > S), a burn pays more than 2 wei under its share, exactly as worked out", r6 && r6.pre.e > r6.pre.s && r6.got === r6.x.out && r6.x.owed - r6.got > 2n, r6 && `E/S ${r6.pre.e}/${r6.pre.s}; burn ${q6} units: owed ${r6.x.owed}, paid ${r6.got}`);
  check("3n", "B4 and B2 on chain: under by less than E/S + 2 wei, and no other holder's share fell", r6 && (r6.x.owed - r6.got) * r6.pre.s < r6.pre.e + 2n * r6.pre.s && othersNotDown(r6), r6 && `${r6.x.owed - r6.got} wei under, bound ${(r6.pre.e + 2n * r6.pre.s) / r6.pre.s}`);

  // B7. E <= S (0.558 wei per unit): a burn owed 1 wei pays 0. The holders left are short at most 1 wei in total (B3).
  const L7 = await newLaunch({ sold: 10n ** 6n, alloc: 10n ** 6n, creator: 0n, dead: 0n, paid: 6n * 10n ** 17n });
  const q7 = await findSize(L7, groups[0], (x) => x.owed >= 1n && x.out === 0n, 400n);
  const r7 = q7 === null ? null : await burnH(L7, groups[0], q7);
  check("3n", "B7 on chain: with E <= S, a burn owed 1 wei can pay 0 (the comment says only a burn worth under 1 wei does)", r7 && r7.pre.e <= r7.pre.s && r7.x.owed >= 1n && r7.got === 0n && r7.x.out === 0n, r7 && `E/S ${r7.pre.e}/${r7.pre.s}; burn ${q7} units: owed ${r7.x.owed}, paid ${r7.got}`);
  check("3n", "B3 on chain: that burn leaves the other holders short at most 1 wei in total", r7 && r7.pre.e * r7.post.s - r7.post.e * r7.pre.s <= r7.pre.s, r7 && `${ratio(r7.pre.e * r7.post.s - r7.post.e * r7.pre.s, r7.pre.s)} wei`);

  // R6. The lifetime floor: from the open on, the share E/S never falls below 4 (L0/T0)^2 (L0: the position's liquidity
  // at the open, T0: tokens not at the dead address then). 150 random steps on the default launch: buys up to 1.5x the
  // pool's ETH, sales, burns, sends to the dead address, burns outside the hook, and another LP adding and removing a
  // narrow position around the price. Then everyone burns: the pool empties (B8).
  const W = await newLaunch();
  const w0 = await st(W);
  const L0 = w0.liq, T0 = w0.ts - w0.dead;
  const floorRatio = (s) => ratio(s.e * T0 * T0, 4n * L0 * L0 * s.s); // the share over the floor: never below 1
  const rnd = mulberry32(1717);
  const part = (x, lo, hi) => (x * BigInt(Math.floor((lo + rnd() * (hi - lo)) * 1e6))) / 1000000n;
  const walkers = [...groups, creatorEOA];
  await tx(W.token.connect(groups[9]).transfer(deployer.address, 2n * M));
  await tx(W.token.connect(deployer).approve(LIQ.target, ethers.MaxUint256));
  let lp = null, minFloor = Infinity, below = 0, steps = 0;
  const kinds = { buy: 0, sell: 0, burn: 0, dead: 0, outsideBurn: 0, lpAdd: 0, lpRemove: 0 };
  for (let i = 0; i < 150; i++) {
    const who = walkers[Math.floor(rnd() * walkers.length)];
    const bal = await W.token.balanceOf(who.address);
    const s = await st(W);
    const k = rnd();
    let amt;
    if (k < 0.3) { amt = part(s.e, 0.001, 1.5); if (amt > 0n) { await buyIn(W, who, amt); kinds.buy++; } }
    else if (k < 0.55) { amt = part(bal, 0.01, 1); if (amt > 0n) { await sellIn(W, who, amt); kinds.sell++; } }
    else if (k < 0.75) { amt = part(bal, 0.01, 1); if (amt > 0n) { await burnH(W, who, amt); kinds.burn++; } }
    else if (k < 0.82) { amt = part(bal, 0.01, 0.2); if (amt > 0n) { await tx(W.token.connect(who).transfer(DEAD, amt)); kinds.dead++; } }
    else if (k < 0.88) { amt = part(bal, 0.01, 0.2); if (amt > 0n) { await tx(W.token.connect(who).burn(amt)); kinds.outsideBurn++; } }
    else if (lp === null) {
      const c = Math.floor(s.tick / 60) * 60;
      lp = { lower: c - 600, upper: c + 600, liq: s.liq / 20n };
      await tx(liqModify(W.key, lp.lower, lp.upper, lp.liq, ethers.ZeroHash, { value: s.e + E18 }));
      kinds.lpAdd++;
    } else { await tx(liqModify(W.key, lp.lower, lp.upper, -lp.liq, ethers.ZeroHash)); lp = null; kinds.lpRemove++; }
    const s2 = await st(W);
    steps++;
    const f = floorRatio(s2);
    minFloor = Math.min(minFloor, f);
    if (f < 1 - 1e-12) below++;
  }
  if (lp !== null) await tx(liqModify(W.key, lp.lower, lp.upper, -lp.liq, ethers.ZeroHash));
  const preFinal = await st(W);
  for (const h of [...walkers, deployer]) { const b = await W.token.balanceOf(h.address); if (b > 0n) await burnH(W, h, b); }
  const wEnd = await st(W);
  const dust = { pm: await W.token.balanceOf(PM.target), router: await W.token.balanceOf(V4R.target), liq: await W.token.balanceOf(LIQ.target) };
  const startFloor = floorRatio(w0);
  check("3n", "R6 on chain: 150 random buys, sales, burns, dead sends, outside burns and another LP's moves never took the share below 4 (L0/T0)^2", below === 0 && steps === 150, `lowest share / floor ${minFloor.toFixed(6)} (${startFloor.toFixed(6)} at the open); ${JSON.stringify(kinds)}`);
  // What is left counted as holders' tokens is p in B8: units Uniswap's rounding kept in the PoolManager, outside every
  // position. Nobody holds them, so they never burn; their share is p x E/S, far under 1 wei at this scale.
  check("3n", "B8 on chain: after that walk, everyone burning empties the pool (no liquidity, at most (p + 1) E/S + 1 wei)", wEnd.liq === 0n && wEnd.e <= ceilDiv((wEnd.s + 1n) * preFinal.e, preFinal.s) + 1n, `${wEnd.liq} liquidity, ${wEnd.e} wei (bound ${ceilDiv((wEnd.s + 1n) * preFinal.e, preFinal.s) + 1n}); p = ${wEnd.s} units (${dust.pm} in the PoolManager, ${dust.router + dust.liq} in the routers)`);

  // R7, R8. What buying to burn can take, against the proven bound: an outsider can take at most (1 - 4PS/(P+S)^2) of
  // the pool's ETH (P: pool tokens, S: holders' tokens), and nothing at all when P <= S.
  const boundRows = [];
  for (const [name, cfg] of [["45/45/5/5", {}], ["40/60", HEAVY], ["20/80", HEAVIER]]) {
    const X = await newLaunch(cfg);
    const s = await st(X);
    const bound = 1 - ratio(4n * s.pt * s.s, (s.pt + s.s) ** 2n);
    const r = await bestBuyBurn(X, outsider);
    const took = ratio(r.gain, s.e);
    boundRows.push({ split: name, poolTokensOverHolders: ratio(s.pt, s.s).toFixed(4), bound: pct(bound, 4), took: pct(took, 4), within: r.gain <= 0n || took <= bound });
  }
  check("3n", "R7 on chain: with no other liquidity, the best buy and burn never takes more than (1 - 4PS/(P+S)^2) of the pool's ETH", boundRows.every((r) => r.within), boundRows.map((r) => `${r.split} ${r.took} <= ${r.bound}`).join("; "));
  check("3n", "R8 on chain: at the default split (pool tokens <= holders' tokens) buying to burn takes nothing", boundRows[0].took.startsWith("-") || boundRows[0].took === "0.0000%", boundRows[0].took);

  // R11. With another LP in the pool, that bound is what the holders who do nothing can lose (R7), not what a buyer can
  // take: the buyer also takes from the LP. 40/60, an LP adds a full-range quarter of the contract's liquidity with
  // tokens from the groups (they stay holders' tokens). The size search runs each buy and burn on chain, since
  // bestBuySize assumes the contract's position is the only liquidity.
  const X11 = await newLaunch(HEAVY);
  const s11 = await st(X11);
  const bound11 = 1 - ratio(4n * s11.pt * s11.s, (s11.pt + s11.s) ** 2n);
  for (const g of groups) await tx(X11.token.connect(g).transfer(deployer.address, (s11.a1 / 4n) / 10n + M / 10n));
  await tx(X11.token.connect(deployer).approve(LIQ.target, ethers.MaxUint256));
  await tx(liqModify(X11.key, TL, TU, s11.liq / 4n, ethers.ZeroHash, { value: s11.a0 / 4n + E18 }));
  const gain11 = (x) => within(async () => { const b = await buyIn(X11, outsider, x); const r = await burnH(X11, outsider, b.tokens); return r.got + b.eth; });
  let lo11 = 0n, hi11 = s11.e;
  for (let k = 0; k < 40; k++) { const m1 = lo11 + (hi11 - lo11) / 3n, m2 = hi11 - (hi11 - lo11) / 3n; if ((await gain11(m1)) < (await gain11(m2))) lo11 = m1; else hi11 = m2; }
  const pre11 = await st(X11);
  const b11 = await buyIn(X11, outsider, (lo11 + hi11) / 2n);
  const r11 = await burnH(X11, outsider, b11.tokens);
  const post11 = await st(X11);
  const took11 = ratio(r11.got + b11.eth, s11.e), fell11 = 1 - ratio(post11.e * pre11.s, pre11.e * post11.s);
  check("3n", "R11 on chain: with another LP in the pool, the best buy and burn takes more than (1 - 4PS/(P+S)^2) of the contract's ETH, while the share falls by no more than that (R7): the rest comes from the LP", took11 > bound11 && fell11 <= bound11, `took ${pct(took11, 4)}, share fell ${pct(fell11, 4)}, bound ${pct(bound11, 4)}`);
  table("3n. Invariants on chain (proofs/invariants.py)", [
    { what: "B6: E > S, a burn under its share", value: r6 ? `${q6} units, owed ${r6.x.owed} wei, paid ${r6.got} (E/S = ${r6.pre.e / r6.pre.s} wei per unit)` : "not found" },
    { what: "B7: E <= S, a burn owed 1 wei", value: r7 ? `${q7} units, paid ${r7.got}` : "not found" },
    { what: "R6: lowest share over the floor", value: `${minFloor.toFixed(6)} over ${steps} steps (${startFloor.toFixed(6)} at the open)` },
    { what: "B8: after everyone burns", value: `${wEnd.liq} liquidity, ${wEnd.e} wei; p = ${wEnd.s} token units Uniswap's rounding kept` },
    ...boundRows.map((r) => ({ what: `R7: buy and burn at ${r.split}`, value: `took ${r.took} of the pool's ETH, bound ${r.bound}` })),
    { what: "R11: buy and burn at 40/60, another LP in the pool", value: `took ${pct(took11, 4)} of the contract's ETH (bound ${pct(bound11, 4)}); the share fell ${pct(fell11, 4)}` }
  ]);
  results.tests["3n_invariants"] = { b6: r6 && { units: q6, owed: r6.x.owed, paid: r6.got, e: r6.pre.e, s: r6.pre.s }, b7: r7 && { units: q7, owed: r7.x.owed, paid: r7.got, e: r7.pre.e, s: r7.pre.s }, floor: { steps, minFloor, startFloor, kinds }, emptied: { liquidity: wEnd.liq, wei: wEnd.e, p: wEnd.s, pInPoolManager: dust.pm }, buyBurnBound: boundRows, withLp: { took: took11, shareFell: fell11, bound: bound11, buy: -b11.eth } };
}

// ---------- summary ----------
check("3n", `C1: in every burn worked out from the chain (${c1.n}), the hook held what the burn owed, so the payout never needs capping at its balance`, c1.n > 0 && c1.broken.length === 0, c1.broken.slice(0, 3).join(", "));
const failed = checks.filter((c) => !c.ok);
table(`Checks: ${checks.length - failed.length} of ${checks.length} pass`, checks.map((c) => ({ test: c.test, check: c.name, ok: c.ok ? "pass" : "FAIL", detail: c.detail.slice(0, 90) })));
results.setup.saltTries = saltTries;
results.checks = checks;
results.seconds = (Date.now() - t0) / 1000;
if (!ONLY) writeFileSync(path.join(root, "results.json"), jstr(results));
console.log(`\n${checks.length - failed.length}/${checks.length} checks pass in ${((Date.now() - t0) / 1000).toFixed(0)} s${ONLY ? "" : "; results.json written"}`);
await conn.close?.();
process.exit(failed.length ? 1 : 0);
