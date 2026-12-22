import { chainFor, checkPricePool } from "@noderune/chain";
import { loadBaseConfig } from "@noderune/core";
import { createPgDb } from "@noderune/db";
import { createViemPaymentSource } from "./viem-source.js";
import { tick } from "./watcher.js";
import { requireSafeBlocks, verifiedClients } from "../chain.js";
import { createLogger, safeErrorText, sleep } from "../runtime.js";

const POLL_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

async function main(): Promise<void> {
  const config = loadBaseConfig();
  requireSafeBlocks(config);
  const log = createLogger("payments-watcher");
  const chainId = chainFor(config.NODERUNE_NETWORK).id;
  const clients = await verifiedClients(config, log);

  const db = createPgDb(config.DATABASE_URL);
  const source = createViemPaymentSource({
    clients,
    receiver: config.PAYMENT_RECEIVER_ADDRESS,
    usdg: config.USDG_ADDRESS,
    weth: config.WETH_ADDRESS,
    pool: config.PRICE_POOL_ADDRESS,
    agentWalletFactory: config.AGENT_WALLET_FACTORY,
    confirmations: config.WATCHER_CONFIRMATIONS,
    finality: config.WATCHER_FINALITY,
  });

  // ETH can only be priced if the pool can answer a 300 s TWAP. USDG works either way.
  try {
    const pool = await checkPricePool(clients[0]!, {
      pool: config.PRICE_POOL_ADDRESS,
      weth: config.WETH_ADDRESS,
      usdg: config.USDG_ADDRESS,
    });
    if (!pool.ok) log("price_pool.warning", { problem: pool.problem ?? "unknown" });
  } catch (err) {
    log("price_pool.unchecked", { error: safeErrorText(err) });
  }
  const state = { lastSampleMs: 0 };

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  log("start", {
    chainId,
    receiver: config.PAYMENT_RECEIVER_ADDRESS,
    agentWalletFactory: config.AGENT_WALLET_FACTORY ?? "none",
  });
  let backoff = POLL_MS;
  while (!stopping) {
    try {
      const r = await tick({
        db,
        source,
        chainId,
        receiver: config.PAYMENT_RECEIVER_ADDRESS,
        usdg: config.USDG_ADDRESS,
        startBlock: config.WATCHER_START_BLOCK,
        maxChunk: BigInt(config.WATCHER_CHUNK_BLOCKS),
        state,
        log,
      });
      if (r.toBlock !== null) {
        log("tick", {
          from: String(r.fromBlock),
          to: String(r.toBlock),
          deposits: r.deposits,
          credited: r.credited,
          priced: r.priced,
        });
      } else if (r.priced > 0) {
        log("tick", { priced: r.priced });
      }
      backoff = POLL_MS;
      await sleep(POLL_MS, () => stopping);
    } catch (err) {
      log("tick.error", { error: safeErrorText(err) });
      source.rotate?.();
      await sleep(backoff, () => stopping);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
  log("stop");
  await db.close();
}

main().catch((err) => {
  console.error(safeErrorText(err));
  process.exit(1);
});
