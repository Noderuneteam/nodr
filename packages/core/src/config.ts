import { z } from "zod";

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x-prefixed 20-byte address")
  .transform((v) => v as `0x${string}`);

const bigintString = z
  .string()
  .regex(/^\d+$/, "must be a non-negative integer")
  .transform((v) => BigInt(v));

/** Mainnet defaults; testnet deployments must set these explicitly. */
/** Made every agent wallet. It is not in our power to change it, so it is only set for a test network. */
const MAINNET_AGENT_WALLET_FACTORY = "0x812c173EE5CBCfB990463ce176c0b9a7AFBFCA3D";
const MAINNET_DEFAULTS = {
  USDG_ADDRESS: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  WETH_ADDRESS: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  PRICE_POOL_ADDRESS: "0x69BfaF19C9f377BB306a89aEd9F6B07e2c1a8d9a",
} as const;

const schema = z.object({
  NODERUNE_NETWORK: z.enum(["mainnet", "testnet"]),
  DATABASE_URL: z.string().min(1),
  RPC_URLS: z.string().optional().default(""),
  PAYMENT_RECEIVER_ADDRESS: address,
  USDG_ADDRESS: address.optional(),
  WETH_ADDRESS: address.optional(),
  PRICE_POOL_ADDRESS: address.optional(),
  /** Payments from a wallet this contract made count for the wallet's owner. */
  AGENT_WALLET_FACTORY: z.preprocess((v) => v || undefined, address.optional()),
  WATCHER_START_BLOCK: bigintString.default(0n),
  WATCHER_CONFIRMATIONS: z.coerce.number().int().min(1).max(10_000).default(20),
  /** "safe" waits until the batch is posted to the parent chain; "latest" is for testnet only. */
  WATCHER_FINALITY: z.enum(["safe", "latest"]).default("safe"),
  WATCHER_CHUNK_BLOCKS: z.coerce.number().int().min(1).max(50_000).default(2_000),
  MIN_TOPUP_USD: z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/)
    .default("1"),
});

export type BaseConfig = Omit<
  z.infer<typeof schema>,
  "USDG_ADDRESS" | "WETH_ADDRESS" | "PRICE_POOL_ADDRESS"
> & {
  USDG_ADDRESS: `0x${string}`;
  WETH_ADDRESS: `0x${string}`;
  PRICE_POOL_ADDRESS: `0x${string}`;
};

/**
 * Parse and validate environment configuration. Fails fast with every problem listed.
 * Testnet requires token and pool addresses to be set, because mainnet addresses
 * would silently point at nothing there.
 */
export function loadBaseConfig(env: Record<string, string | undefined> = process.env): BaseConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const c = parsed.data;
  const pick = (key: keyof typeof MAINNET_DEFAULTS): `0x${string}` => {
    const value = c[key];
    if (value) return value;
    if (c.NODERUNE_NETWORK === "mainnet") return MAINNET_DEFAULTS[key];
    throw new Error(`Invalid configuration:\n  ${key}: required on testnet`);
  };
  return {
    ...c,
    USDG_ADDRESS: pick("USDG_ADDRESS"),
    WETH_ADDRESS: pick("WETH_ADDRESS"),
    PRICE_POOL_ADDRESS: pick("PRICE_POOL_ADDRESS"),
    AGENT_WALLET_FACTORY:
      c.AGENT_WALLET_FACTORY ?? (c.NODERUNE_NETWORK === "mainnet" ? MAINNET_AGENT_WALLET_FACTORY : undefined),
  };
}
