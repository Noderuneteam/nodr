/**
 * Watcher smoke test against the real chain and a real database. Read-only on
 * chain. Points the watcher at an address that receives USDG all the time (the
 * WETH/USDG pool) so there is something to credit, in a throwaway database.
 *
 *   DATABASE_URL=postgres://... RPC_URL=https://... npx tsx scripts/watcher-smoke.ts
 *
 * Never run this against a production database: it credits the pool's senders.
 */
import { createPublicClient, http } from "viem";
import { MAINNET, robinhood } from "@noderune/chain";
import { createPgDb, migrate } from "@noderune/db";
import { createViemPaymentSource } from "../workers/src/payments/viem-source.js";
import { tick } from "../workers/src/payments/watcher.js";

const url = process.env.DATABASE_URL;
if (!url || !/noderune_smoke|e2e/.test(url))
  throw new Error("Use a throwaway DATABASE_URL (it must contain 'e2e' or 'noderune_smoke')");
const finality = (process.env.FINALITY ?? "latest") as "safe" | "latest";

const client = createPublicClient({
  chain: robinhood,
  transport: http(process.env.RPC_URL ?? "https://robinhood-rpc.publicnode.com"),
});
const db = createPgDb(url);
await migrate(db);
await db.query("TRUNCATE watcher_cursors, price_samples", []);

const receiver = (process.env.RECEIVER ?? MAINNET.wethUsdgV3Pool) as `0x${string}`;
const head = await client.getBlockNumber();
const source = createViemPaymentSource({
  clients: [client],
  receiver,
  usdg: MAINNET.usdg,
  weth: MAINNET.weth,
  pool: MAINNET.wethUsdgV3Pool,
  agentWalletFactory: config.AGENT_WALLET_FACTORY,
  confirmations: 20,
  finality,
});
const state = { lastSampleMs: 0 };
const log = (event: string, data: Record<string, unknown> = {}) => console.log(event, JSON.stringify(data));
const opts = {
  db,
  source,
  chainId: 4663,
  receiver,
  usdg: MAINNET.usdg,
  startBlock: head - BigInt(process.env.START_BACK ?? (finality === "safe" ? "7000" : "80")),
  maxChunk: 2_000n,
  state,
  sampleEveryMs: 0,
  log,
};

const depositsBefore = (
  await db.query<{ m: string }>("SELECT coalesce(max(id), 0)::text AS m FROM deposits", [])
).rows[0]!.m;
const ticks = Number(process.env.TICKS ?? "4");
for (let i = 0; i < ticks; i++) {
  const r = await tick(opts);
  console.log(
    "tick",
    i,
    JSON.stringify({
      from: String(r.fromBlock),
      to: String(r.toBlock),
      deposits: r.deposits,
      credited: r.credited,
      priced: r.priced,
    }),
  );
  await new Promise((res) => setTimeout(res, 3_000));
}

const summary = await db.query<{ asset: string; status: string; n: string; usd: string }>(
  "SELECT asset, status, count(*)::text AS n, sum(usd_micro)::text AS usd FROM deposits WHERE id > $1 GROUP BY asset, status",
  [depositsBefore],
);
const samples = await db.query<{ n: string; p: string }>(
  "SELECT count(*)::text AS n, max(price_micro)::text AS p FROM price_samples",
  [],
);
const ledger = await db.query<{ n: string; s: string }>(
  "SELECT count(*)::text AS n, coalesce(sum(amount_micro),0)::text AS s FROM ledger_entries WHERE idempotency_key IN (SELECT 'deposit:' || chain_id || ':' || tx_hash || ':' || log_index FROM deposits WHERE id > $1)",
  [depositsBefore],
);
console.log("deposits", JSON.stringify(summary.rows));
console.log("price_samples", JSON.stringify(samples.rows));
console.log("ledger", JSON.stringify(ledger.rows));
await db.close();
