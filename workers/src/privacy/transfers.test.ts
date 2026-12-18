import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAddress, type Hex } from "viem";
import {
  getTracking,
  readCursor,
  trackWallet,
  transferCursor,
  untrackWallet,
  walletTransfers,
  insertWalletTransfers,
  MAX_STORED_TRANSFERS,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { RangeRefusedError, type Activity, type TransferEvent } from "@noderune/privacy";
import { backfillNext, indexWalletTransfers, type TransferSource } from "./transfers.js";

const TOKEN = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const ME = "0x1000000000000000000000000000000000000001";
const OTHER = "0x2000000000000000000000000000000000000002";
let n = 0;
const ev = (from: string, to: string, block: bigint): TransferEvent => ({
  token: TOKEN,
  from: getAddress(from),
  to: getAddress(to),
  value: 5n,
  blockNumber: block,
  logIndex: n % 1000,
  txHash: `0x${(++n).toString(16).padStart(64, "0")}` as Hex,
});

describe("wallet transfer tracking", () => {
  let db: Db;
  let accountId: string;
  beforeEach(async () => {
    db = await createTestDb();
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO accounts (address) VALUES ($1) RETURNING id",
      [ME],
    );
    accountId = rows[0]!.id;
  });
  afterEach(async () => {
    await db.close();
  });

  function source(logs: TransferEvent[], target: bigint, maxPerCall = 1_000) {
    const s: TransferSource & { calls: number; target: bigint } = {
      calls: 0,
      target,
      targetBlock: async () => s.target,
      async tokenTransfers(_t, from, to) {
        s.calls++;
        const hit = logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to);
        if (hit.length > maxPerCall) throw new RangeRefusedError("too many");
        return hit;
      },
    };
    return s;
  }

  it("starts forward-only, stores only tracked wallets, and splits busy ranges", async () => {
    const logs = [
      ev(OTHER, ME, 150n),
      ev(OTHER, OTHER, 160n),
      ...Array.from({ length: 5 }, (_, i) => ev(OTHER, OTHER, 170n + BigInt(i))),
      ev(ME, OTHER, 190n),
    ];
    const src = source(logs, 100n, 4);
    expect(await indexWalletTransfers({ db, chainId: 4663, source: src, tokens: [TOKEN] })).toEqual({
      stored: 0,
      cursor: 100n,
    });
    src.target = 200n;
    // Nobody tracked: windows advance without reading logs.
    await indexWalletTransfers({ db, chainId: 4663, source: src, tokens: [TOKEN], windowBlocks: 50n });
    expect(src.calls).toBe(0);
    expect(await readCursor(db, transferCursor(4663))).toBe(200n);

    await db.query("DELETE FROM watcher_cursors");
    await indexWalletTransfers({
      db,
      chainId: 4663,
      source: { ...src, targetBlock: async () => 100n },
      tokens: [TOKEN],
    });
    await trackWallet(db, accountId, 4663, ME);
    const r = await indexWalletTransfers({
      db,
      chainId: 4663,
      source: src,
      tokens: [TOKEN],
      windowBlocks: 100n,
      minWindowBlocks: 5n,
    });
    expect(r).toEqual({ stored: 2, cursor: 200n });
    expect((await walletTransfers(db, 4663, ME, 10)).map((t) => t.blockNumber)).toEqual([150n, 190n]);
    expect((await getTracking(db, accountId))!.storedTransfers).toBe(2);
  });

  it("backfills history up to the cursor once, and untracking deletes everything", async () => {
    await indexWalletTransfers({ db, chainId: 4663, source: source([], 500n), tokens: [TOKEN] });
    await trackWallet(db, accountId, 4663, ME.toUpperCase().replace("0X", "0x"));
    let asked: [string, bigint] | null = null;
    const history = async (address: string, toBlock: bigint): Promise<Activity> => {
      asked = [address, toBlock];
      return {
        events: [ev(OTHER, ME, 10n), ev(ME, OTHER, 20n)],
        sentCount: 1,
        coverage: { tokens: [TOKEN], fromBlock: 0n, toBlock, complete: true, nativeTransfers: false },
      };
    };
    expect(await backfillNext({ db, chainId: 4663, history })).toBe(true);
    expect(asked).toEqual([ME, 500n]);
    expect(await getTracking(db, accountId)).toMatchObject({
      backfillStatus: "done",
      backfilledTo: 500n,
      storedTransfers: 2,
    });
    expect(await backfillNext({ db, chainId: 4663, history })).toBe(false);
    // Re-tracking is idempotent and keeps the finished backfill.
    expect((await trackWallet(db, accountId, 4663, ME)).backfillStatus).toBe("done");

    expect(await untrackWallet(db, accountId)).toBe(true);
    expect(await walletTransfers(db, 4663, ME, 10)).toEqual([]);
    expect(await getTracking(db, accountId)).toBeNull();
    expect(await untrackWallet(db, accountId)).toBe(false);
  });

  it("does not count a transfer it already has towards the cap", async () => {
    await trackWallet(db, accountId, 4663, ME);
    const row = (e: TransferEvent) => ({ ...e, address: ME });
    const old = row(ev(OTHER, ME, 1n));
    expect(await insertWalletTransfers(db, 4663, [old])).toBe(1);
    await db.query("UPDATE tracked_wallets SET stored_transfers = $1", [MAX_STORED_TRANSFERS - 1]);
    const fresh = row(ev(OTHER, ME, 2n));
    expect(await insertWalletTransfers(db, 4663, [old, old, fresh, fresh])).toBe(1);
    expect(await walletTransfers(db, 4663, ME, 10)).toHaveLength(2);
    expect(await getTracking(db, accountId)).toMatchObject({
      storedTransfers: MAX_STORED_TRANSFERS,
      capped: false,
    });
  });

  it("caps a very busy wallet instead of growing without bound", async () => {
    await indexWalletTransfers({ db, chainId: 4663, source: source([], 0n), tokens: [TOKEN] });
    await trackWallet(db, accountId, 4663, ME);
    await db.query("UPDATE tracked_wallets SET stored_transfers = $1", [MAX_STORED_TRANSFERS - 1]);
    const logs = [ev(OTHER, ME, 1n), ev(OTHER, ME, 2n), ev(OTHER, ME, 3n)];
    await indexWalletTransfers({ db, chainId: 4663, source: source(logs, 10n), tokens: [TOKEN] });
    const t = (await getTracking(db, accountId))!;
    expect(t).toMatchObject({ storedTransfers: MAX_STORED_TRANSFERS, capped: true });
    expect(await walletTransfers(db, 4663, ME, 10)).toHaveLength(1);
  });
});
