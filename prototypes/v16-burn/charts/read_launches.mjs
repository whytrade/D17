// Reads every D17 mainnet launch (read-only eth_call) and writes charts/launches.json.
// Launch addresses are the D17 launch deployer's CREATE addresses, confirmed by D17Factory.launches().
import { ethers } from "ethers";
import { writeFileSync } from "node:fs";

const RPC = process.env.RPC || "https://ethereum-rpc.publicnode.com";
const FACTORY = "0xB46eb48f982b63B879E00592880D12d1741fDB02";
const DEPLOYER = "0x3Cb0A749Db43660a8e30509064b6c930d1e97928";
const DEAD = "0x000000000000000000000000000000000000dEaD";
const p = new ethers.JsonRpcProvider(RPC, 1, { staticNetwork: true, batchMaxCount: 1 });

const factory = new ethers.Contract(FACTORY, ["function launches(address) view returns (bool,address,address,address,bytes32)"], p);
const L = [
  "function launchPhase() view returns (uint8,uint8,uint256,uint256)",
  "function totalCommittedWeth() view returns (uint256)",
  "function saleTokens() view returns (uint256)",
  "function lpTokens() view returns (uint256)",
  "function effectiveLpTokens() view returns (uint256)",
  "function manualDistributionTokens() view returns (uint256)",
  "function deadTokens() view returns (uint256)",
  "function treasuryBps() view returns (uint16)",
  "function protocolFeeBps() view returns (uint16)",
  "function officialPair() view returns (address)",
  "function officialWethUsedForLp() view returns (uint256)",
  "function officialTokenUsedForLp() view returns (uint256)",
  "function poolCreatedAt() view returns (uint256)",
  "function roundRaised(uint256) view returns (uint256)",
  "function roundDiscoveredPriceWad(uint8) view returns (uint256)",
  "function token() view returns (address)",
];
const T = ["function symbol() view returns (string)", "function name() view returns (string)",
  "function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)"];
const PAIR = ["function getReserves() view returns (uint112,uint112,uint32)", "function token0() view returns (address)"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(c, fn, ...args) {
  for (let i = 0; i < 4; i++) {
    try { return await c[fn](...args); } catch (e) { if (i === 3) return null; await sleep(600 * (i + 1)); }
  }
}
const f = (x) => (x == null ? null : Number(ethers.formatEther(x)));

const out = [];
for (let nonce = 1; nonce <= 25; nonce++) {
  const addr = ethers.getCreateAddress({ from: DEPLOYER, nonce });
  const info = await call(factory, "launches", addr);
  if (!info || !info[0]) continue;
  const l = new ethers.Contract(addr, L, p);
  const tokenAddr = info[2];
  const t = new ethers.Contract(tokenAddr, T, p);
  const r = { launch: addr, token: tokenAddr };
  r.symbol = await call(t, "symbol");
  r.name = await call(t, "name");
  const ph = await call(l, "launchPhase");
  r.phase = ph ? Number(ph[0]) : null;
  for (const k of ["totalCommittedWeth", "saleTokens", "lpTokens", "effectiveLpTokens", "manualDistributionTokens",
    "deadTokens", "officialWethUsedForLp", "officialTokenUsedForLp"]) r[k] = f(await call(l, k));
  r.treasuryBps = Number((await call(l, "treasuryBps")) ?? 0);
  r.protocolFeeBps = Number((await call(l, "protocolFeeBps")) ?? 0);
  r.poolCreatedAt = Number((await call(l, "poolCreatedAt")) ?? 0);
  r.pair = await call(l, "officialPair");
  r.roundRaised = []; r.roundPrice = [];
  for (let i = 0; i < 5; i++) { r.roundRaised.push(f(await call(l, "roundRaised", i))); r.roundPrice.push(f(await call(l, "roundDiscoveredPriceWad", i))); }
  r.totalSupply = f(await call(t, "totalSupply"));
  r.dead = f(await call(t, "balanceOf", DEAD));
  if (r.pair && r.pair !== ethers.ZeroAddress) {
    const pr = new ethers.Contract(r.pair, PAIR, p);
    const res = await call(pr, "getReserves");
    const t0 = await call(pr, "token0");
    if (res && t0) {
      const tokIs0 = t0.toLowerCase() === tokenAddr.toLowerCase();
      r.reserveToken = f(tokIs0 ? res[0] : res[1]);
      r.reserveWeth = f(tokIs0 ? res[1] : res[0]);
    }
  }
  out.push(r);
  console.log(nonce, r.symbol, "phase", r.phase, "pool", r.officialWethUsedForLp, "WETH", r.officialTokenUsedForLp, "tokens");
}
writeFileSync(new URL("./launches.json", import.meta.url), JSON.stringify({ readAt: new Date().toISOString(), rpc: RPC, launches: out }, null, 1));
console.log("launches:", out.length);
