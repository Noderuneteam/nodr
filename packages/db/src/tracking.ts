import type { Db, Queryable } from "./db.js";

/** Cursor of the forward wallet-transfer indexer (shared by the worker and the API). */
export const transferCursor = (chainId: number) => `wallet-transfers:${chainId}`;

export type BackfillStatus = "pending" | "done" | "partial";

/** Transfers kept per tracked wallet; past this the wallet is marked capped. */
export const MAX_STORED_TRANSFERS = 20_000;

export interface Tracking {
  accountId: string;
  chainId: number;
  address: string;
  backfillStatus: BackfillStatus;
  backfilledTo: bigint | null;
  storedTransfers: number;
  capped: boolean;
}

interface TrackingRow {
  account_id: string;
  chain_id: number;
  address: string;
  backfill_status: BackfillStatus;
  backfilled_to: string | null;
  stored_transfers: number;
  capped: boolean;
}

const toTracking = (r: TrackingRow): Tracking => ({
  accountId: r.account_id,
  chainId: r.chain_id,
  address: r.address,
  backfillStatus: r.backfill_status,
  backfilledTo: r.backfilled_to === null ? null : BigInt(r.backfilled_to),
  storedTransfers: r.stored_transfers,
  capped: r.capped,
});

const COLS =
  "account_id, chain_id, address, backfill_status, backfilled_to::text AS backfilled_to, stored_transfers, capped";

/** Track the account's own address (idempotent). */
export async function trackWallet(
  q: Queryable,
  accountId: string,
  chainId: number,
  address: string,
): Promise<Tracking> {
  const { rows } = await q.query<TrackingRow>(
    `INSERT INTO tracked_wallets (account_id, chain_id, address) VALUES ($1, $2, $3)
     ON CONFLICT (account_id) DO UPDATE SET account_id = EXCLUDED.account_id
     RETURNING ${COLS}`,
    [accountId, chainId, address.toLowerCase()],
  );
  return toTracking(rows[0]!);
}

export async function getTracking(q: Queryable, accountId: string): Promise<Tracking | null> {
  const { rows } = await q.query<TrackingRow>(`SELECT ${COLS} FROM tracked_wallets WHERE account_id = $1`, [
    accountId,
  ]);
  return rows[0] ? toTracking(rows[0]) : null;
}

/** Stop tracking and delete every stored transfer of that wallet. */
export async function untrackWallet(db: Db, accountId: string): Promise<boolean> {
  return db.tx(async (q) => {
    const { rows } = await q.query<{ chain_id: number; address: string }>(
      "DELETE FROM tracked_wallets WHERE account_id = $1 RETURNING chain_id, address",
      [accountId],
    );
    const t = rows[0];
    if (!t) return false;
    await q.query("DELETE FROM wallet_transfers WHERE chain_id = $1 AND address = $2", [
      t.chain_id,
      t.address,
    ]);
    return true;
  });
}

/** Addresses whose transfers the indexer keeps (capped wallets excluded). */
export async function trackedAddresses(q: Queryable, chainId: number): Promise<Set<string>> {
  const { rows } = await q.query<{ address: string }>(
    "SELECT address FROM tracked_wallets WHERE chain_id = $1 AND NOT capped",
    [chainId],
  );
  return new Set(rows.map((r) => r.address));
}

export async function nextPendingBackfill(q: Queryable, chainId: number): Promise<Tracking | null> {
  const { rows } = await q.query<TrackingRow>(
    `SELECT ${COLS} FROM tracked_wallets WHERE chain_id = $1 AND backfill_status = 'pending' ORDER BY created_at LIMIT 1`,
    [chainId],
  );
  return rows[0] ? toTracking(rows[0]) : null;
}

export async function finishBackfill(
  q: Queryable,
  chainId: number,
  address: string,
  status: "done" | "partial",
  upTo: bigint,
): Promise<void> {
  await q.query(
    `UPDATE tracked_wallets SET backfill_status = $3, backfilled_to = $4 WHERE chain_id = $1 AND address = $2 AND backfill_status = 'pending'`,
    [chainId, address.toLowerCase(), status, upTo.toString()],
  );
}

export interface WalletTransferRow {
  address: string;
  token: string;
  blockNumber: bigint;
  logIndex: number;
  txHash: string;
  from: string;
  to: string;
  value: bigint;
}

/**
 * Idempotent insert. Each wallet's counter moves with what was really inserted; a wallet that
 * reaches MAX_STORED_TRANSFERS is marked capped and gets no more rows.
 */
export async function insertWalletTransfers(
  q: Queryable,
  chainId: number,
  rows: WalletTransferRow[],
): Promise<number> {
  const byAddress = new Map<string, WalletTransferRow[]>();
  for (const r of rows) {
    const a = r.address.toLowerCase();
    const list = byAddress.get(a);
    if (list) list.push(r);
    else byAddress.set(a, [r]);
  }
  let total = 0;
  for (const [address, list] of byAddress) {
    const { rows: t } = await q.query<{ stored_transfers: number; capped: boolean }>(
      "SELECT stored_transfers, capped FROM tracked_wallets WHERE chain_id = $1 AND address = $2 FOR UPDATE",
      [chainId, address],
    );
    if (!t[0] || t[0].capped) continue; // untracked meanwhile, or full
    const room = MAX_STORED_TRANSFERS - t[0].stored_transfers;
    // Only rows that are new use up room: a range that is read twice must not fill a wallet.
    const res = await q.query<{ fresh: number; inserted: number }>(
      `WITH fresh AS (
         SELECT DISTINCT ON (n.block_number, n.log_index) n.*
         FROM unnest($3::text[], $4::bigint[], $5::int[], $6::text[], $7::text[], $8::text[], $9::numeric[])
           AS n(token, block_number, log_index, tx_hash, from_addr, to_addr, value)
         WHERE NOT EXISTS (
           SELECT 1 FROM wallet_transfers w
           WHERE w.chain_id = $1 AND w.address = $2
             AND w.block_number = n.block_number AND w.log_index = n.log_index)
         ORDER BY n.block_number, n.log_index
       ), stored AS (
         INSERT INTO wallet_transfers
           (chain_id, address, token, block_number, log_index, tx_hash, from_addr, to_addr, value)
         SELECT $1, $2, token, block_number, log_index, tx_hash, from_addr, to_addr, value
         FROM fresh ORDER BY block_number, log_index LIMIT $10
         ON CONFLICT DO NOTHING RETURNING 1
       )
       SELECT (SELECT count(*) FROM fresh)::int AS fresh, (SELECT count(*) FROM stored)::int AS inserted`,
      [
        chainId,
        address,
        list.map((r) => r.token.toLowerCase()),
        list.map((r) => r.blockNumber.toString()),
        list.map((r) => r.logIndex),
        list.map((r) => r.txHash.toLowerCase()),
        list.map((r) => r.from.toLowerCase()),
        list.map((r) => r.to.toLowerCase()),
        list.map((r) => r.value.toString()),
        Math.max(room, 0),
      ],
    );
    const { fresh, inserted } = res.rows[0]!;
    await q.query(
      "UPDATE tracked_wallets SET stored_transfers = stored_transfers + $3, capped = $4 WHERE chain_id = $1 AND address = $2",
      [chainId, address, inserted, fresh > room],
    );
    total += inserted;
  }
  return total;
}

export interface StoredTransfer {
  token: string;
  blockNumber: bigint;
  logIndex: number;
  txHash: string;
  from: string;
  to: string;
  value: bigint;
}

/** A wallet's stored transfers, oldest first. */
export async function walletTransfers(
  q: Queryable,
  chainId: number,
  address: string,
  limit: number,
): Promise<StoredTransfer[]> {
  const { rows } = await q.query<{
    token: string;
    block_number: string;
    log_index: number;
    tx_hash: string;
    from_addr: string;
    to_addr: string;
    value: string;
  }>(
    `SELECT token, block_number::text, log_index, tx_hash, from_addr, to_addr, value::text
       FROM wallet_transfers WHERE chain_id = $1 AND address = $2 ORDER BY block_number, log_index LIMIT $3`,
    [chainId, address.toLowerCase(), limit],
  );
  return rows.map((r) => ({
    token: r.token,
    blockNumber: BigInt(r.block_number),
    logIndex: r.log_index,
    txHash: r.tx_hash,
    from: r.from_addr,
    to: r.to_addr,
    value: BigInt(r.value),
  }));
}
