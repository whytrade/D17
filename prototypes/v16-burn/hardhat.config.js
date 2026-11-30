import { defineConfig } from "hardhat/config";

// Prototype only: its own config, separate from D17's contracts/ folder.
export default defineConfig({
  solidity: {
    version: "0.8.26",
    settings: {
      evmVersion: "cancun",
      viaIR: true,
      optimizer: { enabled: true, runs: 200 },
      metadata: { bytecodeHash: "none" }
    },
    // Uniswap V4 contracts the test deploys straight from npm: the PoolManager, its test routers and its hook-bit
    // checks (v4-core 1.0.2), and the quoter the Uniswap app uses (v4-periphery 1.0.3).
    npmFilesToBuild: [
      "@uniswap/v4-core/src/PoolManager.sol",
      "@uniswap/v4-core/src/test/PoolSwapTest.sol",
      "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol",
      "@uniswap/v4-core/src/test/HooksTest.sol",
      "@uniswap/v4-periphery/src/lens/V4Quoter.sol"
    ]
  },
  networks: {
    hardhat: {
      type: "edr-simulated",
      chainType: "l1",
      // Mainnet rules today, including the 16,777,216 gas cap per transaction (EIP-7825).
      hardfork: "osaka",
      allowUnlimitedContractSize: false,
      blockGasLimit: 60_000_000
    }
  }
});
