import {
  advanceCursor,
  finishBackfill,
  insertWalletTransfers,
  nextPendingBackfill,
  readCursor,
  trackedAddresses,
  transferCursor,
  type Db,
  type WalletTransferRow,
} from "@noderune/db";
import type { Activity, TransferEvent } from "@noderune/privacy";
import { readRange } from "./ranges.js";

export interface TransferSource {
  /** Highest block safe to index. */
  targetBlock(): Promise<bigint>;
  /** Every Transfer log of `token` in [from, to]. Throws RangeRefusedError when the range holds too many. */
  tokenTransfers(token: string, fromBlock: bigint, toBlock: bigint): Promise<TransferEvent[]>;
}

export interface TransferIndexerDeps {
  db: Db;
  chainId: number;
  source: TransferSource;
  tokens: string[];
  windowBlocks?: bigint;
  minWindowBlocks?: bigint;
  maxWindows?: number;
  log?(event: string, data?: Record<string, unknown>): void;
}

/**
 * Forward pass over all transfers of the tracked tokens, keeping only rows that touch a
 * tracked wallet (the chain carries ~2.4M of these transfers a day; storing all of them is
 * not an option). The tracked set is re-read for every window, so a wallet tracked mid-pass
 * is covered from the next window on, and its backfill covers everything up to the cursor.
 */
export async function indexWalletTransfers(
  d: TransferIndexerDeps,
): Promise<{ stored: number; cursor: bigint }> {
  const name = transferCursor(d.chainId);
  const target = await d.source.targetBlock();
  const existing = await readCursor(d.db, name);
  if (existing === null) {
    // Forward only: history comes from per-wallet backfills.
    await advanceCursor(d.db, name, target);
    return { stored: 0, cursor: target };
  }
  const window = d.windowBlocks ?? 5_000n;
  const minWindow = d.minWindowBlocks ?? 50n;
  let cursor = existing;
  let stored = 0;

  for (let i = 0; i < (d.maxWindows ?? 10) && cursor < target; i++) {
    const from = cursor + 1n;
    const to = from + window - 1n < target ? from + window - 1n : target;
    const tracked = await trackedAddresses(d.db, d.chainId);
    const rows: WalletTransferRow[] = [];
    if (tracked.size > 0) {
      for (const token of d.tokens) {
        const read = (a: bigint, b: bigint) => d.source.tokenTransfers(token, a, b);
        for (const e of await readRange(read, from, to, minWindow)) {
          const base = {
            token: e.token,
            blockNumber: e.blockNumber,
            logIndex: e.logIndex,
            txHash: e.txHash,
            from: e.from,
            to: e.to,
            value: e.value,
          };
          const f = e.from.toLowerCase();
          const t = e.to.toLowerCase();
          if (tracked.has(f)) rows.push({ ...base, address: f });
          if (tracked.has(t) && t !== f) rows.push({ ...base, address: t });
        }
      }
    }
    stored += await d.db.tx(async (q) => {
      const n = rows.length > 0 ? await insertWalletTransfers(q, d.chainId, rows) : 0;
      await advanceCursor(q, name, to);
      return n;
    });
    cursor = to;
  }
  if (stored > 0) d.log?.("transfers.stored", { count: stored, cursor: cursor.toString() });
  return { stored, cursor };
}

export interface BackfillDeps {
  db: Db;
  chainId: number;
  /** Bounded, paced history read for one wallet up to `toBlock`. */
  history(address: string, toBlock: bigint): Promise<Activity>;
  log?(event: string, data?: Record<string, unknown>): void;
}

/** History for the oldest pending tracked wallet, up to the forward cursor. One wallet per call. */
export async function backfillNext(d: BackfillDeps): Promise<boolean> {
  const pending = await nextPendingBackfill(d.db, d.chainId);
  if (!pending) return false;
  const upTo = await readCursor(d.db, transferCursor(d.chainId));
  if (upTo === null) return false; // the forward indexer has not started yet
  const activity = await d.history(pending.address, upTo);
  const rows: WalletTransferRow[] = activity.events.map((e) => ({
    address: pending.address,
    token: e.token,
    blockNumber: e.blockNumber,
    logIndex: e.logIndex,
    txHash: e.txHash,
    from: e.from,
    to: e.to,
    value: e.value,
  }));
  await d.db.tx(async (q) => {
    await insertWalletTransfers(q, d.chainId, rows);
    await finishBackfill(
      q,
      d.chainId,
      pending.address,
      activity.coverage.complete ? "done" : "partial",
      upTo,
    );
  });
  d.log?.("backfill.finished", { complete: activity.coverage.complete, transfers: rows.length });
  return true;
}
