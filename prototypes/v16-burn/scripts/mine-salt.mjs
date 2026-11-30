// Mines a CREATE2 salt that puts a D17BurnHook at a valid Uniswap V4 hook address, with plain keccak in JS.
//
// Uniswap reads which hooks a pool calls from the low 14 bits of the hook's address; the hook's must be exactly
// HOOK_FLAGS, or its constructor refuses the address. The address depends on the deployer, the salt and the hash of
// the init code (the hook's creation code with its constructor arguments: PoolManager, token, WETH, D17's liquidity
// vault, burn delay), so a salt is mined per launch, once the token and vault addresses and the launch's burn delay are
// known. Each try has a 1 in 2^14 chance.
//
//   node scripts/mine-salt.mjs <deployer address> <init code hash> [--start N]
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

/// Only before-initialize (bit 13): Uniswap calls the hook when a pool naming it is created, and never during a trade,
/// a liquidity change or a donation.
export const HOOK_FLAGS = 1n << 13n;
const U256 = (1n << 256n) - 1n;

/// The init code hash of a hook: keccak256(creation code ++ abi.encode(poolManager, token, weth, vault, burnDelay)).
/// `vault` is D17's liquidity vault (the only address that can open the pool), not D17's launch contract.
/// The burn delay (seconds) is set per launch, so it is part of the hash and of the mined salt.
export function hookInitCodeHash(bytecode, poolManager, token, weth, vault, burnDelay) {
  if (burnDelay === undefined) throw new Error("burnDelay (seconds) is a constructor argument: pass it");
  const args = ethers.AbiCoder.defaultAbiCoder().encode(["address", "address", "address", "address", "uint256"], [poolManager, token, weth, vault, BigInt(burnDelay)]);
  return ethers.keccak256(ethers.concat([bytecode, args]));
}

/// The first salt at or after `start` whose CREATE2 address from `deployer` has exactly `flags` in its low 14 bits.
/// Returns { salt (32-byte hex), address, tries, next }.
export function mineSalt({ deployer, initCodeHash, flags = HOOK_FLAGS, start = 0n, maxTries = 50_000_000 }) {
  if (!ethers.isAddress(deployer)) throw new Error(`not an address: ${deployer}`);
  if (!ethers.isHexString(initCodeHash, 32)) throw new Error(`not a 32-byte hash: ${initCodeHash}`);
  const want = Number(BigInt(flags) & 0x3fffn);
  // 0xff ++ deployer (20 bytes) ++ salt (32 bytes) ++ init code hash (32 bytes) = 85 bytes.
  const buf = new Uint8Array(85);
  buf[0] = 0xff;
  buf.set(ethers.getBytes(ethers.getAddress(deployer)), 1);
  buf.set(ethers.getBytes(initCodeHash), 53);
  const s0 = BigInt(start) & U256;
  buf.set(ethers.getBytes(ethers.toBeHex(s0, 32)), 21);
  for (let tries = 1; tries <= maxTries; tries++) {
    const h = ethers.keccak256(buf);
    if ((parseInt(h.slice(-4), 16) & 0x3fff) === want) {
      const s = (s0 + BigInt(tries - 1)) & U256;
      return { salt: ethers.toBeHex(s, 32), address: ethers.getAddress("0x" + h.slice(-40)), tries, next: (s + 1n) & U256 };
    }
    for (let i = 52; i >= 21; i--) { // the salt + 1, big-endian
      if (buf[i] === 255) buf[i] = 0;
      else { buf[i]++; break; }
    }
  }
  throw new Error(`no salt in ${maxTries} tries`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const [deployer, initCodeHash] = args.filter((a) => !a.startsWith("--"));
  if (!deployer || !initCodeHash) {
    console.error("usage: node scripts/mine-salt.mjs <deployer address> <init code hash> [--start N]");
    process.exit(2);
  }
  const i = args.indexOf("--start");
  const start = i >= 0 ? BigInt(args[i + 1]) : BigInt(ethers.hexlify(randomBytes(32)));
  const m = mineSalt({ deployer, initCodeHash, start });
  console.log(JSON.stringify({ salt: m.salt, address: m.address, tries: m.tries }));
}
