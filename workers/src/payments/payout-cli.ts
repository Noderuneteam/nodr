import { parseGwei, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { chainFor, createChainClient, parseRpcUrls } from "@noderune/chain";
import { formatUsd, loadBaseConfig, usd } from "@noderune/core";
import { createPgDb, dropLease } from "@noderune/db";
import { requireSafeBlocks } from "../chain.js";
import { createGasCheck, createLogger, safeErrorText, sleep } from "../runtime.js";
import { PAYOUT_HOLDER, payoutLease, payoutTick } from "./payout.js";
import { createPayoutChain } from "./payout-chain.js";

const POLL_MS = 5_000;

async function main(): Promise<void> {
  const config = loadBaseConfig();
  const extra = z
    .object({
      PAYOUT_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      PAYOUT_DAILY_USD: z
        .string()
        .regex(/^\d+(\.\d{1,6})?$/)
        .default("2000"),
      PAYOUT_MAX_GAS_GWEI: z
        .string()
        .regex(/^\d+(\.\d{1,9})?$/)
        .default("1"),
    })
    .safeParse(process.env);
  // Never echo the value: only the field is named.
  if (!extra.success)
    throw new Error(`Invalid configuration: ${extra.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  requireSafeBlocks(config);
  const account = privateKeyToAccount(extra.data.PAYOUT_PRIVATE_KEY as Hex);
  // The owner's page refills this address. A wrong one would send the money to somebody else.
  const told = process.env.PAYOUT_ADDRESS;
  if (told && told.toLowerCase() !== account.address.toLowerCase())
    throw new Error("Invalid configuration: PAYOUT_ADDRESS is not the address of PAYOUT_PRIVATE_KEY");
  const maxGasPrice = parseGwei(extra.data.PAYOUT_MAX_GAS_GWEI);

  const log = createLogger("payout");
  const chain = chainFor(config.NODERUNE_NETWORK);
  const rpcUrls = parseRpcUrls(config.RPC_URLS);
  const client = createChainClient(config.NODERUNE_NETWORK, rpcUrls);
  const reported = await client.getChainId();
  if (reported !== chain.id) throw new Error(`RPC reports chain ${reported}, expected ${chain.id}`);

  const adapter = createPayoutChain({
    client,
    chain,
    writeUrl: rpcUrls[0] ?? chain.rpcUrls.default.http[0]!,
    account,
    usdg: config.USDG_ADDRESS,
    finality: config.WATCHER_FINALITY,
    maxGasPrice,
  });

  const db = createPgDb(config.DATABASE_URL);
  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));
  log("start", { chainId: chain.id, payer: account.address, floatUsd: formatUsd(await adapter.float()) });
  const checkGas = createGasCheck(() => client.getBalance({ address: account.address }), log);
  while (!stopping) {
    try {
      await checkGas();
      const r = await payoutTick({
        db,
        chain: adapter,
        chainId: chain.id,
        dailyLimitMicro: usd(extra.data.PAYOUT_DAILY_USD),
        log,
        errorText: safeErrorText,
      });
      if (r.sent + r.paid + r.held + r.released > 0) log("tick", { ...r });
    } catch (err) {
      log("tick.error", { error: safeErrorText(err) });
    }
    await sleep(POLL_MS, () => stopping);
  }
  await dropLease(db, payoutLease(chain.id), PAYOUT_HOLDER);
  log("stop");
  await db.close();
}

main().catch((err) => {
  console.error(safeErrorText(err));
  process.exit(1);
});
