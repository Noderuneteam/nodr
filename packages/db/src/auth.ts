import type { Queryable } from "./db.js";

export async function createNonce(q: Queryable, nonce: string, ttlSeconds: number): Promise<void> {
  await q.query(
    "INSERT INTO auth_nonces (nonce, expires_at) VALUES ($1, now() + make_interval(secs => $2))",
    [nonce, ttlSeconds],
  );
}

/** True if the nonce exists, is unused and has not expired. Does not consume it. */
export async function isNonceUsable(q: Queryable, nonce: string): Promise<boolean> {
  const { rows } = await q.query(
    "SELECT 1 FROM auth_nonces WHERE nonce = $1 AND used_at IS NULL AND expires_at > now()",
    [nonce],
  );
  return rows.length === 1;
}

/** Consume a nonce exactly once. Two concurrent logins with one nonce: only one wins. */
export async function consumeNonce(q: Queryable, nonce: string): Promise<boolean> {
  const { rows } = await q.query(
    "UPDATE auth_nonces SET used_at = now() WHERE nonce = $1 AND used_at IS NULL AND expires_at > now() RETURNING nonce",
    [nonce],
  );
  return rows.length === 1;
}

/** Delete expired nonces and long-dead sessions. Both tables are indexed on expires_at. */
export async function pruneAuth(q: Queryable): Promise<void> {
  await q.query("DELETE FROM auth_nonces WHERE expires_at < now() - interval '1 day'", []);
  await q.query("DELETE FROM sessions WHERE expires_at < now() - interval '30 days'", []);
}

export async function createSession(
  q: Queryable,
  s: { accountId: string; tokenHash: string; ttlSeconds: number; userAgent: string | null },
): Promise<void> {
  await q.query(
    `INSERT INTO sessions (account_id, token_hash, user_agent, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [s.accountId, s.tokenHash, s.userAgent?.slice(0, 200) ?? null, s.ttlSeconds],
  );
}

export interface SessionInfo {
  sessionId: string;
  accountId: string;
  address: string;
  /** How long ago the wallet signed in, by the database's clock. */
  ageSeconds: number;
}

export async function findSession(q: Queryable, tokenHash: string): Promise<SessionInfo | null> {
  const { rows } = await q.query<{ id: string; account_id: string; address: string; age: string }>(
    `SELECT s.id, s.account_id, a.address, extract(epoch FROM now() - s.created_at)::bigint::text AS age
     FROM sessions s JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [tokenHash],
  );
  const r = rows[0];
  return r
    ? { sessionId: r.id, accountId: r.account_id, address: r.address, ageSeconds: Number(r.age) }
    : null;
}

export async function revokeSession(q: Queryable, sessionId: string): Promise<void> {
  await q.query("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [sessionId]);
}

export async function revokeAllSessions(q: Queryable, accountId: string): Promise<void> {
  await q.query("UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL", [
    accountId,
  ]);
}

export interface LedgerView {
  id: string;
  kind: string;
  amountMicro: bigint;
  asset: string | null;
  createdAt: string;
}

/**
 * Recent ledger entries for one account, newest first. Only user-safe fields. Calls to the AI API come
 * as one line per day, kind "ai": an agent makes hundreds, and they would push everything else out.
 */
export async function listLedger(q: Queryable, accountId: string, limit: number): Promise<LedgerView[]> {
  const { rows } = await q.query<{
    id: string;
    kind: string;
    amount: string;
    asset: string | null;
    created_at: Date | string;
  }>(
    `SELECT id::text AS id, kind, amount::text AS amount, asset, created_at FROM (
       (SELECT e.id, e.kind::text AS kind, e.amount_micro AS amount, e.memo->>'asset' AS asset, e.created_at
        FROM ledger_entries e LEFT JOIN reservations r ON r.id = e.reservation_id
        WHERE e.account_id = $1 AND (r.purpose IS NULL OR r.purpose NOT IN ('ai', 'disk')) ORDER BY e.id DESC LIMIT $2)
       UNION ALL
       (SELECT max(e.id), r.purpose, SUM(e.amount_micro), NULL, max(e.created_at)
        FROM ledger_entries e JOIN reservations r ON r.id = e.reservation_id
        WHERE e.account_id = $1 AND r.purpose IN ('ai', 'disk')
        GROUP BY r.purpose, (r.created_at AT TIME ZONE 'utc')::date HAVING SUM(e.amount_micro) <> 0)
     ) lines ORDER BY lines.id DESC LIMIT $2`,
    [accountId, limit],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    amountMicro: BigInt(r.amount),
    asset: r.asset,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}
