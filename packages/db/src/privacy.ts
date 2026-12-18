import type { Queryable } from "./db.js";

export type LabelKind = "exchange" | "robinhood" | "bridge" | "service";

const ADDRESS = /^0x[0-9a-f]{40}$/;

/** Labels for the given addresses, keyed by lowercase address. */
export async function labelsFor(
  q: Queryable,
  addresses: string[],
): Promise<Map<string, { kind: LabelKind; name: string }>> {
  const wanted = [...new Set(addresses.map((a) => a.toLowerCase()).filter((a) => ADDRESS.test(a)))];
  const out = new Map<string, { kind: LabelKind; name: string }>();
  if (wanted.length === 0) return out;
  const { rows } = await q.query<{ address: string; kind: LabelKind; name: string }>(
    "SELECT address, kind, name FROM address_labels WHERE address = ANY($1::text[])",
    [wanted],
  );
  for (const r of rows) out.set(r.address, { kind: r.kind, name: r.name });
  return out;
}

export async function upsertLabel(
  q: Queryable,
  l: { address: string; kind: LabelKind; name: string; source: string },
): Promise<void> {
  await q.query(
    `INSERT INTO address_labels (address, kind, name, source) VALUES ($1, $2, $3, $4)
     ON CONFLICT (address) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name, source = EXCLUDED.source`,
    [l.address.toLowerCase(), l.kind, l.name, l.source],
  );
}

export async function removeLabel(q: Queryable, address: string): Promise<boolean> {
  const r = await q.query("DELETE FROM address_labels WHERE address = $1 RETURNING address", [
    address.toLowerCase(),
  ]);
  return r.rows.length > 0;
}

export interface AnnouncementRow {
  blockNumber: bigint;
  logIndex: number;
  txHash: string;
  schemeId: bigint;
  stealthAddress: string;
  caller: string;
  ephemeralPubKey: string;
  metadata: string;
  viewTag: number | null;
}

/** Idempotent: a re-scanned range inserts nothing twice. */
export async function insertAnnouncements(
  q: Queryable,
  chainId: number,
  rows: AnnouncementRow[],
): Promise<number> {
  let inserted = 0;
  for (const r of rows) {
    const res = await q.query(
      `INSERT INTO stealth_announcements
         (chain_id, block_number, log_index, tx_hash, scheme_id, stealth_address, caller, ephemeral_pub_key, metadata, view_tag)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING RETURNING id`,
      [
        chainId,
        r.blockNumber.toString(),
        r.logIndex,
        r.txHash.toLowerCase(),
        r.schemeId.toString(),
        r.stealthAddress.toLowerCase(),
        r.caller.toLowerCase(),
        r.ephemeralPubKey.toLowerCase(),
        r.metadata.toLowerCase(),
        r.viewTag,
      ],
    );
    inserted += res.rows.length;
  }
  return inserted;
}

export interface StoredAnnouncement {
  id: string;
  blockNumber: string;
  txHash: string;
  schemeId: string;
  stealthAddress: string;
  caller: string;
  ephemeralPubKey: string;
  metadata: string;
  viewTag: number | null;
}

/** Page of announcements after `afterId`, oldest first. Ids grow with insertion. */
export async function listAnnouncements(
  q: Queryable,
  chainId: number,
  afterId: bigint,
  limit: number,
): Promise<StoredAnnouncement[]> {
  const { rows } = await q.query<StoredAnnouncement>(
    `SELECT id::text AS id, block_number::text AS "blockNumber", tx_hash AS "txHash", scheme_id::text AS "schemeId",
            stealth_address AS "stealthAddress", caller, ephemeral_pub_key AS "ephemeralPubKey", metadata, view_tag AS "viewTag"
       FROM stealth_announcements WHERE chain_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
    [chainId, afterId.toString(), Math.max(1, Math.min(limit, 1000))],
  );
  return rows;
}

export async function readCursor(q: Queryable, name: string): Promise<bigint | null> {
  const { rows } = await q.query<{ block_number: string }>(
    "SELECT block_number::text AS block_number FROM watcher_cursors WHERE name = $1",
    [name],
  );
  return rows[0] ? BigInt(rows[0].block_number) : null;
}

/** Forward only: a stale writer can never rewind it. */
export async function advanceCursor(q: Queryable, name: string, block: bigint): Promise<void> {
  await q.query(
    `INSERT INTO watcher_cursors (name, block_number) VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE
       SET block_number = GREATEST(watcher_cursors.block_number, EXCLUDED.block_number), updated_at = now()`,
    [name, block.toString()],
  );
}
