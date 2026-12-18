import type { Address } from "viem";

/**
 * Mainnet (4663) addresses, each one checked on the chain itself.
 * Testnet addresses are filled in once our own contracts are deployed there.
 */
export const MAINNET = {
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
  v4PoolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951",
  /** Uniswap v3 WETH/USDG 0.05% pool, used as the ETH price source. */
  wethUsdgV3Pool: "0x69BfaF19C9f377BB306a89aEd9F6B07e2c1a8d9a",
  entryPointV06: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
  entryPointV08: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
} as const satisfies Record<string, Address>;

/** USDG EIP-712 domain. `version()` reverts on-chain; the domain was recovered off-chain. */
export const USDG_DOMAIN = {
  name: "Global Dollar",
  version: "1",
} as const;

export const USDG_DECIMALS = 6;
