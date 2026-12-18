import { parseGwei, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { chainFor, createChainClient, isAuthorizationUsed, parseRpcUrls } from "@noderune/chain";
import { loadBaseConfig } from "@noderune/core";
import { createPgDb } from "@noderune/db";
import { createGasCheck, createLogger, safeErrorText, sleep } from "../runtime.js";
import { createAuthorizationSender } from "./sender.js";
import { settlerTick, type SettlerChain } from "./settler.js";

const POLL_MS = 2_000;

async function main(): Promise<void> {
  const config = loadBaseConfig();
  const extra = z
    .object({
      SETTLER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex key"),
      /** Pending top-ups wait while the network gas price is above this. */
      SETTLER_MAX_GAS_GWEI: z
        .string()
        .regex(/^\d+(\.\d{1,9})?$/)
        .default("1"),
    })
    .safeParse(process.env);
  // Never echo the value: zod issues only name the field.
  if (!extra.success)
    throw new Error(`Invalid configuration: ${extra.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  const account = privateKeyToAccount(extra.data.SETTLER_PRIVATE_KEY as Hex);
  const maxGasPrice = parseGwei(extra.data.SETTLER_MAX_GAS_GWEI);

  const log = createLogger("settler");
  const network = config.NODERUNE_NETWORK;
  const chain = chainFor(network);
  const rpcUrls = parseRpcUrls(config.RPC_URLS);
  const client = createChainClient(network, rpcUrls);
  const urls = rpcUrls.length > 0 ? rpcUrls : [...chain.rpcUrls.default.http];
  const sender = createAuthorizationSender({
    client,
    chain,
    writeUrl: urls[0]!,
    account,
    usdg: config.USDG_ADDRESS,
    maxGasPrice,
  });

  const reported = await client.getChainId();
  if (reported !== chain.id) throw new Error(`RPC reports chain ${reported}, expected ${chain.id}`);

  const adapter: SettlerChain = {
    isUsed: (payer, nonce) => isAuthorizationUsed(client, config.USDG_ADDRESS, payer, nonce),
    ...sender,
    now: () => BigInt(Math.floor(Date.now() / 1000)),
  };

  const db = createPgDb(config.DATABASE_URL);
  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));

  log("start", { chainId: chain.id, settler: account.address });
  const checkGas = createGasCheck(() => client.getBalance({ address: account.address }), log);
  while (!stopping) {
    try {
      await checkGas();
      const r = await settlerTick({
        db,
        chain: adapter,
        chainId: chain.id,
        usdg: config.USDG_ADDRESS,
        receiver: config.PAYMENT_RECEIVER_ADDRESS,
        log,
        errorText: safeErrorText,
      });
      if (r.confirmed + r.consumed + r.failed + r.expired + r.retried > 0) log("tick", { ...r });
    } catch (err) {
      log("tick.error", { error: safeErrorText(err) });
    }
    await sleep(POLL_MS, () => stopping);
  }
  log("stop");
  await db.close();
}

main().catch((err) => {
  console.error(safeErrorText(err));
  process.exit(1);
});
