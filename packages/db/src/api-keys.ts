import { randomUUID } from "node:crypto";
import { big, type Db, type Queryable } from "./db.js";
import { lockAccount, reserveIn, settleIn } from "./ledger.js";

export const MAX_API_KEYS = 10;
/** Answers one account can wait for at the same time. */
export const MAX_OPEN_AI_CALLS = 5;

/** The start of today, in UTC. A key's day begins there. */
export const TODAY = "date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'";
/**
 * What key k used today: answers and rentals, at their price or, while they run, at the most they can cost,
 * and what it added today to a rental of an earlier day.
 */
const USED_TODAY = `(
  (SELECT COALESCE(SUM(COALESCE(charged_micro, held_micro)), 0) FROM ai_calls
   WHERE key_id = k.id AND created_at >= ${TODAY})
  + (SELECT COALESCE(SUM(COALESCE(j.charged_micro, r.amount_micro)), 0)
     FROM compute_jobs j JOIN reservations r ON r.id = j.reservation_id
     WHERE j.api_key_id = k.id AND j.created_at >= ${TODAY})
  + (SELECT COALESCE(SUM(key_extra_micro), 0) FROM compute_jobs
     WHERE api_key_id = k.id AND created_at < ${TODAY} AND key_extra_day = ${TODAY}))`;

export interface ApiKeyView {
  id: string;
  name: string;
  hint: string;
  dailyLimitMicro: bigint;
  /** May this key rent machines? */
  canRent: boolean;
  /** May its rentals use the owner's kept disks? */
  canUseDisks: boolean;
  /** Charged today, plus the most that answers on their way and running rentals can cost. */
  usedTodayMicro: bigint;
  callsToday: number;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Null when the account already has as many keys as it may have. */
export async function createApiKey(
  db: Db,
  k: {
    accountId: string;
    name: string;
    keyHash: string;
    hint: string;
    dailyLimitMicro: bigint;
    canRent?: boolean;
    canUseDisks?: boolean;
  },
): Promise<string | null> {
  return db.tx(async (q) => {
    await lockAccount(q, k.accountId);
    const { rows } = await q.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM api_keys WHERE account_id = $1 AND revoked_at IS NULL",
      [k.accountId],
    );
    if (Number(rows[0]!.n) >= MAX_API_KEYS) return null;
    const made = await q.query<{ id: string }>(
      `INSERT INTO api_keys (account_id, name, key_hash, hint, daily_limit_micro, can_rent, can_use_disks)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        k.accountId,
        k.name,
        k.keyHash,
        k.hint,
        big(k.dailyLimitMicro),
        k.canRent ?? false,
        k.canUseDisks ?? false,
      ],
    );
    return made.rows[0]!.id;
  });
}

export async function listApiKeys(q: Queryable, accountId: string): Promise<ApiKeyView[]> {
  const { rows } = await q.query<{
    id: string;
    name: string;
    hint: string;
    cap: string;
    can_rent: boolean;
    can_use_disks: boolean;
    used: string;
    calls: string;
    created_at: Date | string;
    last_used_at: Date | string | null;
  }>(
    `SELECT k.id, k.name, k.hint, k.daily_limit_micro::text AS cap, k.can_rent, k.can_use_disks, k.created_at, k.last_used_at,
            ${USED_TODAY}::text AS used,
            (SELECT count(*) FROM ai_calls WHERE key_id = k.id AND created_at >= ${TODAY})::text AS calls
     FROM api_keys k
     WHERE k.account_id = $1 AND k.revoked_at IS NULL
     ORDER BY k.created_at, k.id`,
    [accountId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    hint: r.hint,
    dailyLimitMicro: BigInt(r.cap),
    canRent: r.can_rent,
    canUseDisks: r.can_use_disks,
    usedTodayMicro: BigInt(r.used),
    callsToday: Number(r.calls),
    createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
}

/** False when the account has no such key in use. */
export async function revokeApiKey(q: Queryable, accountId: string, id: string): Promise<boolean> {
  const { rows } = await q.query(
    "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL RETURNING id",
    [id, accountId],
  );
  return rows.length === 1;
}

export async function findApiKey(
  q: Queryable,
  keyHash: string,
): Promise<{
  keyId: string;
  accountId: string;
  address: string;
  canRent: boolean;
  canUseDisks: boolean;
} | null> {
  const { rows } = await q.query<{
    id: string;
    account_id: string;
    address: string;
    can_rent: boolean;
    can_use_disks: boolean;
  }>(
    `SELECT k.id, k.account_id, a.address, k.can_rent, k.can_use_disks FROM api_keys k JOIN accounts a ON a.id = k.account_id
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [keyHash],
  );
  const r = rows[0];
  return r
    ? {
        keyId: r.id,
        accountId: r.account_id,
        address: r.address,
        canRent: r.can_rent,
        canUseDisks: r.can_use_disks,
      }
    : null;
}

/**
 * For a rental ordered or lengthened with a key, inside the transaction that does it: throws KeyRefusedError when the
 * key is gone, may not rent, or would go over its day. Takes the account lock, so an answer ordered at
 * the same moment cannot use the same money.
 */
export async function spendFromKey(
  q: Queryable,
  c: { keyId: string; accountId: string; amountMicro: bigint },
): Promise<void> {
  await lockAccount(q, c.accountId);
  const { rows } = await q.query<{ cap: string; used: string }>(
    `SELECT k.daily_limit_micro::text AS cap, ${USED_TODAY}::text AS used FROM api_keys k
     WHERE k.id = $1 AND k.account_id = $2 AND k.revoked_at IS NULL AND k.can_rent`,
    [c.keyId, c.accountId],
  );
  if (!rows[0]) throw new KeyRefusedError("revoked");
  const left = BigInt(rows[0].cap) - BigInt(rows[0].used);
  if (c.amountMicro > left) throw new KeyRefusedError("key_limit", left > 0n ? left : 0n);
  await q.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [c.keyId]);
}

export class KeyRefusedError extends Error {
  constructor(
    readonly reason: "revoked" | "key_limit",
    readonly leftMicro: bigint = 0n,
  ) {
    super(`key refused: ${reason}`);
  }
}

export class AiCallRefusedError extends Error {
  constructor(
    /** revoked: the key is gone. busy: too many answers on their way. key_limit: this key's day is used up. closed: everyone's is. */
    readonly reason: "revoked" | "busy" | "key_limit" | "closed",
  ) {
    super(`AI call refused: ${reason}`);
  }
}

/**
 * Sets aside the most one answer can cost, within the account's balance, the key's daily limit and
 * the limit for all accounts together. Throws InsufficientCreditError or AiCallRefusedError.
 */
export async function openAiCall(
  db: Db,
  c: { keyId: string; accountId: string; model: string; holdMicro: bigint; everyoneDailyMicro: bigint },
): Promise<string> {
  return db.tx(async (q) => {
    // Calls of one account queue up here, so two at once cannot both take the last of a limit.
    await lockAccount(q, c.accountId);
    // The limit for everyone spans accounts, so opening a call also waits for the other accounts. Always
    // taken after the account lock and used nowhere else, so the two cannot block each other for good.
    await q.query("SELECT pg_advisory_xact_lock(4663002)");
    const { rows } = await q.query<{ cap: string; used: string; open: string; everyone: string }>(
      `SELECT k.daily_limit_micro::text AS cap,
              ${USED_TODAY}::text AS used,
              (SELECT count(*) FROM ai_calls WHERE account_id = k.account_id AND closed_at IS NULL)::text AS open,
              (SELECT COALESCE(SUM(COALESCE(charged_micro, held_micro)), 0) FROM ai_calls
               WHERE created_at >= ${TODAY})::text AS everyone
       FROM api_keys k WHERE k.id = $1 AND k.account_id = $2 AND k.revoked_at IS NULL`,
      [c.keyId, c.accountId],
    );
    const k = rows[0];
    if (!k) throw new AiCallRefusedError("revoked");
    if (Number(k.open) >= MAX_OPEN_AI_CALLS) throw new AiCallRefusedError("busy");
    if (BigInt(k.used) + c.holdMicro > BigInt(k.cap)) throw new AiCallRefusedError("key_limit");
    if (BigInt(k.everyone) + c.holdMicro > c.everyoneDailyMicro) throw new AiCallRefusedError("closed");

    const id = randomUUID();
    const reservationId = await reserveIn(q, {
      accountId: c.accountId,
      amount: c.holdMicro,
      purpose: "ai",
      key: `ai:${id}`,
    });
    await q.query(
      `INSERT INTO ai_calls (id, key_id, account_id, reservation_id, model, held_micro)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, c.keyId, c.accountId, reservationId, c.model, big(c.holdMicro)],
    );
    await q.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [c.keyId]);
    return id;
  });
}

/** Charges what the answer cost (nothing if there was none) and gives the rest back. Only the first call counts. */
export async function closeAiCall(
  db: Db,
  id: string,
  used: { chargeMicro: bigint; inputTokens: number; outputTokens: number } | null,
): Promise<bigint> {
  return db.tx(async (q) => {
    const { rows } = await q.query<{ reservation_id: string; charged: string | null }>(
      "SELECT reservation_id, charged_micro::text AS charged FROM ai_calls WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!rows[0]) throw new Error(`Unknown AI call ${id}`);
    if (rows[0].charged !== null) return BigInt(rows[0].charged);
    const { charged } = await settleIn(q, rows[0].reservation_id, used?.chargeMicro ?? 0n);
    await q.query(
      `UPDATE ai_calls SET charged_micro = $2, input_tokens = $3, output_tokens = $4, closed_at = now()
       WHERE id = $1`,
      [id, big(charged), used?.inputTokens ?? null, used?.outputTokens ?? null],
    );
    return charged;
  });
}

/** Gives back what was set aside for answers that can no longer arrive, such as after a restart. */
export async function releaseStaleAiCalls(db: Db, olderThanSeconds: number): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM ai_calls WHERE closed_at IS NULL AND created_at < now() - make_interval(secs => $1)
     ORDER BY created_at LIMIT 200`,
    [olderThanSeconds],
  );
  for (const r of rows) await closeAiCall(db, r.id, null);
  return rows.length;
}

/** The money stays in the ledger; which model answered when is nobody's business after that. */
export async function pruneAiCalls(q: Queryable): Promise<void> {
  await q.query("DELETE FROM ai_calls WHERE closed_at < now() - interval '30 days'", []);
}

/** Remember that a key was used for something free. At most one write a minute. */
export async function noteKeyUse(q: Queryable, keyId: string): Promise<void> {
  await q.query(
    `UPDATE api_keys SET last_used_at = now()
     WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [keyId],
  );
}
