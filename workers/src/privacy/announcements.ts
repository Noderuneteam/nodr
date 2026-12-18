import { advanceCursor, insertAnnouncements, readCursor, type AnnouncementRow, type Db } from "@noderune/db";

import { readRange } from "./ranges.js";

/** Where announcements come from: the ERC-5564 Announcer's logs. */
export interface AnnouncementSource {
  /** Highest block safe to index (the `safe` block on mainnet). */
  targetBlock(): Promise<bigint>;
  /** Announcement logs in [from, to]. Throws RangeRefusedError when the range is too big. */
  logs(fromBlock: bigint, toBlock: bigint): Promise<AnnouncementRow[]>;
}

export interface IndexerDeps {
  db: Db;
  chainId: number;
  source: AnnouncementSource;
  /** First block to index when there is no cursor yet. */
  startBlock: bigint;
  windowBlocks?: bigint;
  minWindowBlocks?: bigint;
  /** Windows per pass, so one pass stays short and shutdown stays quick. */
  maxWindows?: number;
  log?(event: string, data?: Record<string, unknown>): void;
}

const MAX_METADATA_HEX = 2 + 2 * 1024;

/**
 * Anyone can call announce() with any bytes. Keep only what a scheme-1 wallet can use, and
 * never let one oversized or malformed announcement stall the index (the table rejects it).
 */
export function usableAnnouncement(r: AnnouncementRow): AnnouncementRow | null {
  if (r.schemeId !== 1n || !/^0x0[23][0-9a-fA-F]{64}$/.test(r.ephemeralPubKey)) return null;
  if (!/^0x([0-9a-fA-F]{2})*$/.test(r.metadata)) return null;
  return r.metadata.length > MAX_METADATA_HEX ? { ...r, metadata: r.metadata.slice(0, MAX_METADATA_HEX) } : r;
}

export const announcementCursor = (chainId: number) => `stealth-announcements:${chainId}`;

/**
 * One pass of the public announcement index. Each window's rows and the cursor move in one
 * transaction, so a crash re-reads at most one window and inserts nothing twice.
 */
export async function indexAnnouncements(d: IndexerDeps): Promise<{ indexed: number; cursor: bigint }> {
  const name = announcementCursor(d.chainId);
  const window = d.windowBlocks ?? 1_000_000n;
  const minWindow = d.minWindowBlocks ?? 1_000n;
  let cursor = (await readCursor(d.db, name)) ?? d.startBlock - 1n;
  const target = await d.source.targetBlock();
  let indexed = 0;
  let skipped = 0;

  for (let i = 0; i < (d.maxWindows ?? 20) && cursor < target; i++) {
    const from = cursor + 1n;
    const to = from + window - 1n < target ? from + window - 1n : target;
    const fetched = await readRange((a, b) => d.source.logs(a, b), from, to, minWindow);
    const rows = fetched.map(usableAnnouncement).filter((x): x is AnnouncementRow => x !== null);
    skipped += fetched.length - rows.length;
    indexed += await d.db.tx(async (q) => {
      const n = await insertAnnouncements(q, d.chainId, rows);
      await advanceCursor(q, name, to);
      return n;
    });
    cursor = to;
  }
  if (indexed > 0 || skipped > 0)
    d.log?.("announcements.indexed", { count: indexed, skipped, cursor: cursor.toString() });
  return { indexed, cursor };
}
