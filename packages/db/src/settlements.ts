import { big, type Db, type Queryable } from "./db.js";
import { ensureAccount } from "./ledger.js";

/**
 * pending -> submitted -> confirmed (our transaction succeeded)
 *                      -> consumed  (the authorization was used or cancelled by a transaction that was not ours)
 *                      -> failed / expired
 * Credit never depends on this status: the watcher credits from the Transfer log.
 */
export type SettlementStatus = "pending" | "submitted" | "confirmed" | "consumed" | "failed" | "expired";

export interface SettlementRow {
  id: string;
  chainId: number;
  token: string;
  payer: string;
  recipient: string;
  nonce: string;
  valueRaw: bigint;
  validAfter: bigint;
  validBefore: bigint;
  signature: string;
  status: SettlementStatus;
  txHash: string | null;
  error: string | null;
  attempts: number;
  /** Seconds since the row last changed, from the database clock. */
  ageSeconds: number;
}

const COLUMNS = `id, chain_id, token, payer, recipient, nonce, value_raw::text AS value_raw,
  valid_after::text AS valid_after, valid_before::text AS valid_before, signature, status,
  tx_hash, error, attempts, EXTRACT(EPOCH FROM (now() - updated_at))::float8 AS age_seconds`;

interface RawRow {
  id: string;
  chain_id: number;
  token: string;
  payer: string;
  recipient: string;
  nonce: string;
  value_raw: string;
  valid_after: string;
  valid_before: string;
  signature: string;
  status: SettlementStatus;
  tx_hash: string | null;
  error: string | null;
  attempts: number;
  age_seconds: number;
}

function toRow(r: RawRow): SettlementRow {
  return {
    id: r.id,
    chainId: r.chain_id,
    token: r.token,
    payer: r.payer,
    recipient: r.recipient,
    nonce: r.nonce,
    valueRaw: BigInt(r.value_raw),
    validAfter: BigInt(r.valid_after),
    validBefore: BigInt(r.valid_before),
    signature: r.signature,
    status: r.status,
    txHash: r.tx_hash,
    error: r.error,
    attempts: r.attempts,
    ageSeconds: Number(r.age_seconds),
  };
}

export interface NewSettlement {
  chainId: number;
  token: string;
  payer: string;
  recipient: string;
  nonce: string;
  valueRaw: bigint;
  validAfter: bigint;
  validBefore: bigint;
  signature: string;
}

export class TooManyOpenSettlementsError extends Error {}

export async function findSettlement(
  q: Queryable,
  chainId: number,
  payer: string,
  nonce: string,
): Promise<SettlementRow | null> {
  const { rows } = await q.query<RawRow>(
    `SELECT ${COLUMNS} FROM settlements WHERE chain_id = $1 AND payer = $2 AND nonce = $3`,
    [chainId, payer.toLowerCase(), nonce.toLowerCase()],
  );
  return rows[0] ? toRow(rows[0]) : null;
}

export async function countOpenSettlements(q: Queryable, payer: string): Promise<number> {
  const { rows } = await q.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM settlements WHERE payer = $1 AND status IN ('pending', 'submitted')",
    [payer.toLowerCase()],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Queue an authorization. Idempotent per (chain, payer, nonce): resubmitting the
 * same authorization returns the existing row instead of a duplicate.
 * Caps how many open settlements one payer may have, so nobody can make the
 * settler spend gas on a flood of small top-ups. Runs in one transaction with the
 * payer's account row locked, so concurrent requests cannot all pass the cap.
 */
export async function enqueueSettlement(
  db: Db,
  s: NewSettlement,
  maxOpenPerPayer: number,
): Promise<{ row: SettlementRow; created: boolean }> {
  return db.tx(async (q) => {
    const accountId = await ensureAccount(q, s.payer);
    await q.query("SELECT id FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);

    const existing = await findSettlement(q, s.chainId, s.payer, s.nonce);
    if (existing) return { row: existing, created: false };
    if ((await countOpenSettlements(q, s.payer)) >= maxOpenPerPayer) {
      throw new TooManyOpenSettlementsError("Too many top-ups in progress for this wallet");
    }

    const inserted = await q.query<RawRow>(
      `INSERT INTO settlements
         (chain_id, token, payer, recipient, nonce, value_raw, valid_after, valid_before, signature)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${COLUMNS}`,
      [
        s.chainId,
        s.token.toLowerCase(),
        s.payer.toLowerCase(),
        s.recipient.toLowerCase(),
        s.nonce.toLowerCase(),
        big(s.valueRaw),
        big(s.validAfter),
        big(s.validBefore),
        s.signature.toLowerCase(),
      ],
    );
    return { row: toRow(inserted.rows[0]!), created: true };
  });
}

export async function getSettlement(q: Queryable, id: string): Promise<SettlementRow | null> {
  const { rows } = await q.query<RawRow>(`SELECT ${COLUMNS} FROM settlements WHERE id = $1`, [id]);
  return rows[0] ? toRow(rows[0]) : null;
}

/** Oldest pending rows first. Kept apart from submitted rows so those can never starve the queue. */
export async function listPendingSettlements(
  q: Queryable,
  chainId: number,
  limit: number,
): Promise<SettlementRow[]> {
  const { rows } = await q.query<RawRow>(
    `SELECT ${COLUMNS} FROM settlements WHERE chain_id = $1 AND status = 'pending'
     ORDER BY updated_at LIMIT $2`,
    [chainId, limit],
  );
  return rows.map(toRow);
}

/** Submitted rows untouched for `staleSeconds`, least recently checked first. */
export async function listStaleSubmitted(
  q: Queryable,
  chainId: number,
  staleSeconds: number,
  limit: number,
): Promise<SettlementRow[]> {
  const { rows } = await q.query<RawRow>(
    `SELECT ${COLUMNS} FROM settlements
     WHERE chain_id = $1 AND status = 'submitted' AND updated_at <= now() - make_interval(secs => $2)
     ORDER BY updated_at LIMIT $3`,
    [chainId, staleSeconds, limit],
  );
  return rows.map(toRow);
}

/** Mark a row as checked without changing it, so reconciliation rotates through every stale row. */
export async function touchSettlement(q: Queryable, id: string): Promise<void> {
  await q.query("UPDATE settlements SET updated_at = now() WHERE id = $1", [id]);
}

/**
 * Move a settlement from one status to another. Returns false if someone else
 * already moved it, which makes every transition safe against double processing.
 */
export async function transitionSettlement(
  q: Queryable,
  id: string,
  from: SettlementStatus,
  to: SettlementStatus,
  patch: { txHash?: string | null; error?: string | null; incrementAttempts?: boolean } = {},
): Promise<boolean> {
  const { rows } = await q.query<{ id: string }>(
    `UPDATE settlements SET
       status = $3,
       tx_hash = CASE WHEN $4::boolean THEN $5 ELSE tx_hash END,
       error = CASE WHEN $6::boolean THEN $7 ELSE error END,
       attempts = attempts + CASE WHEN $8::boolean THEN 1 ELSE 0 END,
       updated_at = now()
     WHERE id = $1 AND status = $2
     RETURNING id`,
    [
      id,
      from,
      to,
      patch.txHash !== undefined,
      patch.txHash ?? null,
      patch.error !== undefined,
      patch.error === undefined || patch.error === null ? null : patch.error.slice(0, 500),
      patch.incrementAttempts === true,
    ],
  );
  return rows.length === 1;
}
