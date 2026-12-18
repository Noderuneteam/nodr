import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAnnouncements, readCursor, type AnnouncementRow, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { RangeRefusedError } from "@noderune/privacy";
import { announcementCursor, indexAnnouncements, type AnnouncementSource } from "./announcements.js";

const row = (block: bigint, i = 0): AnnouncementRow => ({
  blockNumber: block,
  logIndex: i,
  txHash: `0x${block.toString(16).padStart(62, "0")}${i.toString(16).padStart(2, "0")}`,
  schemeId: 1n,
  stealthAddress: `0x${"ab".repeat(20)}`,
  caller: `0x${"cd".repeat(20)}`,
  ephemeralPubKey: `0x02${"11".repeat(32)}`,
  metadata: "0x07",
  viewTag: 7,
});

describe("announcement indexer", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await db.close();
  });

  function source(rows: AnnouncementRow[], target: bigint, maxRange: bigint) {
    const s: AnnouncementSource & { calls: number; down: boolean } = {
      calls: 0,
      down: false,
      targetBlock: async () => target,
      async logs(from, to) {
        s.calls++;
        if (s.down) throw new Error("rpc down");
        if (to - from + 1n > maxRange) throw new RangeRefusedError("range too large");
        return rows.filter((r) => r.blockNumber >= from && r.blockNumber <= to);
      },
    };
    return s;
  }

  it("does not split a range because of an outage", async () => {
    let asked = 0;
    const src = {
      targetBlock: async () => 10_000n,
      logs: async () => {
        asked++;
        throw new Error("Too Many Requests");
      },
    };
    await expect(indexAnnouncements({ db, chainId: 4663, source: src, startBlock: 1n })).rejects.toThrow();
    expect(asked).toBe(1);
  });

  it("indexes from the start block, splits refused ranges and moves the cursor", async () => {
    const src = source([row(5n), row(5n, 1), row(4_000n), row(9_999n)], 10_000n, 3_000n);
    const r = await indexAnnouncements({
      db,
      chainId: 4663,
      source: src,
      startBlock: 1n,
      windowBlocks: 10_000n,
      minWindowBlocks: 1_000n,
    });
    expect(r).toEqual({ indexed: 4, cursor: 10_000n });
    expect(await readCursor(db, announcementCursor(4663))).toBe(10_000n);
    const page = await listAnnouncements(db, 4663, 0n, 10);
    expect(page.map((a) => a.blockNumber)).toEqual(["5", "5", "4000", "9999"]);
    expect(page[0]).toMatchObject({ stealthAddress: `0x${"ab".repeat(20)}`, viewTag: 7, schemeId: "1" });
    expect((await listAnnouncements(db, 4663, BigInt(page[1]!.id), 10)).length).toBe(2);
    expect(await listAnnouncements(db, 1, 0n, 10)).toEqual([]);
  });

  it("is idempotent and never moves the cursor past a failed window", async () => {
    const rows = [row(10n), row(20n)];
    const src = source(rows, 100n, 1_000n);
    await indexAnnouncements({ db, chainId: 4663, source: src, startBlock: 0n, windowBlocks: 50n });
    await db.query("DELETE FROM watcher_cursors");
    expect(
      (await indexAnnouncements({ db, chainId: 4663, source: src, startBlock: 0n, windowBlocks: 50n }))
        .indexed,
    ).toBe(0);

    const later = source([...rows, row(150n)], 200n, 1_000n);
    later.down = true;
    await expect(
      indexAnnouncements({
        db,
        chainId: 4663,
        source: later,
        startBlock: 0n,
        windowBlocks: 50n,
        minWindowBlocks: 50n,
      }),
    ).rejects.toThrow("rpc down");
    expect(await readCursor(db, announcementCursor(4663))).toBe(100n);
    later.down = false;
    expect(
      (await indexAnnouncements({ db, chainId: 4663, source: later, startBlock: 0n, windowBlocks: 50n }))
        .indexed,
    ).toBe(1);
  });

  it("skips announcements a scheme-1 wallet cannot use instead of stalling", async () => {
    const huge = { ...row(3n), ephemeralPubKey: `0x02${"11".repeat(600)}` };
    const otherScheme = { ...row(4n), schemeId: 2n };
    const longMeta = { ...row(6n), metadata: `0x07${"ee".repeat(5000)}` };
    const r = await indexAnnouncements({
      db,
      chainId: 4663,
      source: source([huge, otherScheme, longMeta, row(8n)], 10n, 100n),
      startBlock: 0n,
    });
    expect(r).toEqual({ indexed: 2, cursor: 10n });
    const page = await listAnnouncements(db, 4663, 0n, 10);
    expect(page.map((x) => x.blockNumber)).toEqual(["6", "8"]);
    expect(page[0]!.metadata.length).toBe(2 + 2 * 1024);
  });

  it("rejects malformed rows at the database", async () => {
    const bad = { ...row(1n), stealthAddress: "not-an-address" };
    await expect(
      indexAnnouncements({ db, chainId: 4663, source: source([bad], 10n, 100n), startBlock: 0n }),
    ).rejects.toThrow();
    expect(await readCursor(db, announcementCursor(4663))).toBeNull();
  });
});
