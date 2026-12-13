// Indexer smoke: runs the real server against a scripted JSON-RPC chain.
// Covers log dedupe, reorg rollback, locker-refresh backoff, activity cursors,
// CORS for disallowed and [::1] origins, and IPv6 rate-limit buckets.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateFile = path.join(root, "data/smoke-indexer-state.json");
const apiPort = 18797;
const launch = "0xE0831c88D450556a54806F214a3cc57CD85E9010";
const locker = "0x1740E1aae68B3f88f815962FCA6EDEBB4B6BFf77";
const launchIface = new ethers.Interface(JSON.parse(await readFile(path.join(root, "abi/D17Launch.abi.json"), "utf8")));
const factoryIface = new ethers.Interface(JSON.parse(await readFile(path.join(root, "abi/D17Factory.abi.json"), "utf8")));
const factory = JSON.parse(await readFile(path.join(root, "deployments/mainnet.json"), "utf8")).contracts.d17Factory;

// ---- scripted chain -------------------------------------------------------
const chain = { head: 10, fork: "a", logs: [], calls: { eth_call: 0 } };
const blockHash = (n) => ethers.keccak256(ethers.toUtf8Bytes(`${n <= 7 ? "base" : chain.fork}:${n}`));
const txHash = (label) => ethers.keccak256(ethers.toUtf8Bytes(`tx:${label}`));
function commitLog(blockNumber, tx, logIndex, amount) {
  const { data, topics } = launchIface.encodeEventLog("RoundCommitted", [locker, 0, amount]);
  return { blockNumber, tx, logIndex, address: launch, data, topics };
}
// The factory announces the launch in block 2, so the launch is watched the way
// it is in production (and is re-discovered when a reorg replays state).
function launchCreatedLog() {
  const { data, topics } = factoryIface.encodeEventLog("LaunchCreated", [
    ethers.Wallet.createRandom().address, launch, "0x000000000000000000000000000000000000dEaD",
    "0x000000000000000000000000000000000000bEEF", ethers.ZeroHash,
  ]);
  return { blockNumber: 2, tx: txHash("create"), logIndex: 0, address: factory, data, topics };
}
function block(n) {
  return {
    number: ethers.toQuantity(n), hash: blockHash(n), parentHash: n === 0 ? ethers.ZeroHash : blockHash(n - 1),
    timestamp: ethers.toQuantity(1_700_000_000 + n * 12), nonce: "0x0000000000000000", difficulty: "0x0",
    gasLimit: "0x1c9c380", gasUsed: "0x0", miner: ethers.ZeroAddress, extraData: "0x",
    baseFeePerGas: "0x1", transactions: [], logsBloom: `0x${"00".repeat(256)}`, sha3Uncles: ethers.ZeroHash,
    stateRoot: ethers.ZeroHash, receiptsRoot: ethers.ZeroHash, transactionsRoot: ethers.ZeroHash, size: "0x0",
    mixHash: ethers.ZeroHash, uncles: [],
  };
}
function rpcResult(method, params) {
  chain.calls[method] = (chain.calls[method] || 0) + 1;
  if (method === "eth_chainId") return "0x1";
  if (method === "net_version") return "1";
  if (method === "eth_blockNumber") return ethers.toQuantity(chain.head);
  if (method === "eth_getBlockByNumber") {
    const n = params[0] === "latest" ? chain.head : Number(params[0]);
    return n > chain.head ? null : block(n);
  }
  if (method === "eth_getLogs") {
    const from = Number(params[0].fromBlock);
    const to = Number(params[0].toBlock);
    return chain.logs.filter((log) => log.blockNumber >= from && log.blockNumber <= to).map((log) => ({
      address: log.address, topics: log.topics, data: log.data,
      blockNumber: ethers.toQuantity(log.blockNumber), blockHash: blockHash(log.blockNumber),
      transactionHash: log.tx, transactionIndex: "0x0", logIndex: ethers.toQuantity(log.logIndex), removed: false,
    }));
  }
  throw Object.assign(new Error("execution reverted"), { code: 3 });
}
const rpc = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    const requests = JSON.parse(body);
    const answer = (request) => {
      try {
        return { jsonrpc: "2.0", id: request.id, result: rpcResult(request.method, request.params || []) };
      } catch (error) {
        return { jsonrpc: "2.0", id: request.id, error: { code: error.code || -32000, message: error.message } };
      }
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(Array.isArray(requests) ? requests.map(answer) : answer(requests)));
  });
});
await new Promise((resolve) => rpc.listen(0, "127.0.0.1", resolve));
const rpcUrl = `http://127.0.0.1:${rpc.address().port}`;

const baseEnv = {
  ...process.env,
  LOAD_DOTENV: "0",
  CHAIN_ID: "1",
  RPC_URL: rpcUrl,
  STATE_FILE: stateFile,
  FACTORY_DEPLOYMENT_FILE: "./deployments/mainnet.json",
  MAINNET_HOSTED_DEPLOY_ENABLED: "0",
  CONFIRMATIONS: "0",
  RPC_RETRY_ATTEMPTS: "1",
  HOST: "127.0.0.1",
  PORT: String(apiPort),
};

const failures = [];
function check(value, label) {
  if (!value) failures.push(label);
}

try {
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, `${JSON.stringify({
    schema: "d17-reference-api-state-v1",
    chainId: 1, startBlock: 1, latestBlock: 0, indexedToBlock: 0,
    blocks: {}, addressKinds: {},
    launches: {}, lockers: {}, launchLockers: {}, metadataEvents: {}, events: [],
  }, null, 2)}\n`);

  // Run 1: a batch transaction emits two identical commits; block 8 holds tx "x".
  chain.logs = [
    launchCreatedLog(),
    commitLog(5, txHash("batch"), 0, 100n),
    commitLog(5, txHash("batch"), 1, 100n),
    commitLog(8, txHash("x"), 0, 7n),
  ];
  await indexOnce();
  let state = JSON.parse(await readFile(stateFile, "utf8"));
  const batch = state.events.filter((event) => event.txHash === txHash("batch"));
  check(batch.length === 2, `two identical logs in one transaction are both indexed (got ${batch.length})`);
  check(state.indexedToBlock === 10, "indexed to head");

  // Run 2: blocks 8+ are replaced; block 8 now holds tx "y" instead of "x", and
  // block 10 (no logs) has a new hash. The indexer must notice and re-index.
  chain.fork = "b";
  chain.head = 12;
  chain.logs = [...chain.logs.slice(0, 3), commitLog(8, txHash("y"), 0, 9n)];
  await indexOnce();
  state = JSON.parse(await readFile(stateFile, "utf8"));
  const txs = new Set(state.events.map((event) => event.txHash));
  check(!txs.has(txHash("x")), "reorged-out transaction is removed");
  check(txs.has(txHash("y")), "transaction from the new fork is indexed");
  check(state.events.filter((event) => event.txHash === txHash("batch")).length === 2, "batch commits survive the re-index");

  // Server mode: launch with full API state, one locker whose reads all fail.
  state.launches[launch] = {
    ...(state.launches[launch] || {}), launch, createdBlock: 1,
    config: {}, tokenomics: {}, apiSnapshotRefreshedAt: new Date().toISOString(),
    rounds: Array.from({ length: 5 }, (_, round) => ({ round, start: "1", end: "2", shareBps: "2000" })),
  };
  state.launchLockers[launch] = [locker];
  state.lockers[locker] = {
    locker,
    balanceSnapshots: { [launch]: { lockedWeth: null, withdrawableWeth: null, accountedWeth: null, position: null, refreshedAt: new Date(Date.now() - 60_000).toISOString() } },
  };
  await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  const server = spawn(process.execPath, ["src/server.mjs"], {
    cwd: root,
    env: {
      ...baseEnv,
      INDEX_POLL_MS: "600000",
      CORS_ALLOWED_ORIGINS: "http://allowed.example",
      TRUST_PROXY_HEADERS: "1",
      HTTP_RATE_LIMIT_MAX: "20",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let serverErr = "";
  server.stderr.on("data", (chunk) => { serverErr += chunk; });
  try {
    await waitForOk(`http://127.0.0.1:${apiPort}/api/health`);
    const before = chain.calls.eth_call || 0;
    const timings = [];
    for (let i = 0; i < 4; i++) {
      const started = Date.now();
      const res = await fetch(`http://127.0.0.1:${apiPort}/api/launches/${launch}/lockers`, { headers: { "x-forwarded-for": `198.51.100.${i + 1}` } });
      timings.push(Date.now() - started);
      check(res.ok, `locker request ${i + 1} succeeds`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const lockerCalls = (chain.calls.eth_call || 0) - before;
    // One locker read is ~9 calls. Before: every request re-read it (36+).
    check(lockerCalls > 0 && lockerCalls <= 12, `unreadable locker is re-read at most once per window (eth_call=${lockerCalls})`);

    const activity = await fetch(`http://127.0.0.1:${apiPort}/api/launches/${launch}/activity?cursor=0xnot-a-real-cursor`, { headers: { "x-forwarded-for": "198.51.100.50" } });
    check(activity.status === 400, `unknown activity cursor is a 400 (got ${activity.status})`);
    const page1 = await (await fetch(`http://127.0.0.1:${apiPort}/api/launches/${launch}/activity?limit=1`, { headers: { "x-forwarded-for": "198.51.100.50" } })).json();
    const page2 = await (await fetch(`http://127.0.0.1:${apiPort}/api/launches/${launch}/activity?limit=1&cursor=${page1.data.nextCursor}`, { headers: { "x-forwarded-for": "198.51.100.50" } })).json();
    check(page2.data?.items[0]?.id && page2.data.items[0].id !== page1.data.items[0].id, "a known cursor still pages forward");

    const sandboxed = await fetch(`http://127.0.0.1:${apiPort}/api/health`, { headers: { origin: "null", "x-forwarded-for": "198.51.100.51" } });
    check(sandboxed.status === 403, "sandboxed (null) origin is rejected");
    check(!sandboxed.headers.has("access-control-allow-origin"), `no Access-Control-Allow-Origin for a rejected origin (got ${sandboxed.headers.get("access-control-allow-origin")})`);
    const loopback6 = await fetch(`http://127.0.0.1:${apiPort}/api/health`, { headers: { origin: "http://[::1]:3000", "x-forwarded-for": "198.51.100.52" } });
    check(loopback6.status === 200, `http://[::1] dev origin is treated as loopback (got ${loopback6.status})`);

    const statuses = [];
    for (let i = 1; i <= 21; i++) {
      const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`, { headers: { "x-forwarded-for": `2001:db8:abcd:12::${i.toString(16)}` } });
      statuses.push(res.status);
    }
    check(statuses.slice(0, 20).every((status) => status === 200) && statuses[20] === 429, `addresses in one IPv6 /64 share a rate-limit bucket (last status ${statuses[20]})`);
    const otherPrefix = await fetch(`http://127.0.0.1:${apiPort}/api/health`, { headers: { "x-forwarded-for": "2001:db8:abcd:13::1" } });
    check(otherPrefix.status === 200, "a different /64 has its own bucket");
  } finally {
    server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
    if (failures.length && serverErr) console.error(serverErr.slice(-2000));
  }
} finally {
  rpc.close();
  await rm(stateFile, { force: true });
  await rm(`${stateFile}.tmp`, { force: true });
}

if (failures.length) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  console.error(`D17 indexer smoke: ${failures.length} failure(s)`);
  process.exit(1);
}
console.log("D17 indexer smoke: PASS");

function indexOnce() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["src/server.mjs"], {
      cwd: root,
      env: { ...baseEnv, INDEX_ONCE: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error(`INDEX_ONCE timed out: ${stderr}`)); }, 30_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`INDEX_ONCE exited ${code}: ${stderr}`));
    });
  });
}

async function waitForOk(url) {
  let lastError;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const res = await fetch(url, { headers: { "x-forwarded-for": "198.51.100.99" } });
      if (res.status < 500) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not start: ${lastError?.message}`);
}
