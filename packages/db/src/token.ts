import { big, type Db, type Queryable } from "./db.js";

/** Days the average looks back. */
export const HOLDER_WINDOW_DAYS = 7;
/** The average is never taken over fewer samples: in the first day after launch a balance counts only in part. */
export const HOLDER_MIN_RUNS = 24;

/** Accounts worth sampling: someone is signed in with them. */
export async function accountsToSample(q: Queryable): Promise<{ id: string; address: string }[]> {
  const { rows } = await q.query<{ id: string; address: string }>(
    `SELECT a.id, a.address FROM accounts a
     WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.account_id = a.id AND s.revoked_at IS NULL AND s.expires_at > now()) ORDER BY a.id`,
    [],
  );
  return rows;
}

export async function secondsSinceLastSample(q: Queryable, token: string): Promise<number | null> {
  const { rows } = await q.query<{ s: number | null }>(
    "SELECT EXTRACT(EPOCH FROM (now() - max(taken_at)))::float8 AS s FROM holder_sample_runs WHERE token = $1",
    [token.toLowerCase()],
  );
  return rows[0]?.s === null || rows[0]?.s === undefined ? null : Number(rows[0].s);
}

/** Store one complete run. Accounts without a balance are left out and count as zero. */
export async function recordHolderSample(
  db: Db,
  token: string,
  balances: { accountId: string; balanceRaw: bigint }[],
): Promise<void> {
  const held = balances.filter((b) => b.balanceRaw > 0n);
  await db.tx(async (q) => {
    const { rows } = await q.query<{ id: string }>(
      "INSERT INTO holder_sample_runs (token) VALUES ($1) RETURNING id::text AS id",
      [token.toLowerCase()],
    );
    if (held.length > 0) {
      await q.query(
        `INSERT INTO holder_samples (run_id, account_id, balance_raw)
         SELECT $1::bigint, t.a, t.b FROM unnest($2::uuid[], $3::numeric[]) AS t(a, b)`,
        [rows[0]!.id, held.map((b) => b.accountId), held.map((b) => big(b.balanceRaw))],
      );
    }
    await q.query("DELETE FROM holder_sample_runs WHERE taken_at < now() - make_interval(days => $1)", [
      HOLDER_WINDOW_DAYS + 1,
    ]);
  });
}

/**
 * Average balance over the window. Runs in which the account held nothing count as zero, and one
 * run counts for at most `capRaw`: a huge balance borrowed for an hour must not make up for a week.
 */
export async function averageHolding(
  q: Queryable,
  token: string,
  accountId: string,
  capRaw: bigint,
): Promise<bigint> {
  const { rows } = await q.query<{ avg: string }>(
    `WITH runs AS (SELECT id FROM holder_sample_runs WHERE token = $1 AND taken_at > now() - make_interval(days => $3))
     SELECT DIV(COALESCE((SELECT SUM(LEAST(balance_raw, $5::numeric)) FROM holder_samples WHERE account_id = $2 AND run_id IN (SELECT id FROM runs)), 0),
                GREATEST((SELECT count(*) FROM runs), $4))::text AS avg`,
    [token.toLowerCase(), accountId, HOLDER_WINDOW_DAYS, HOLDER_MIN_RUNS, big(capRaw)],
  );
  return BigInt(rows[0]!.avg);
}

/**
 * Count one use and say whether it was still within the limit. One statement, so parallel
 * requests cannot share the last one.
 */
export async function takeDaily(
  q: Queryable,
  accountId: string,
  what: string,
  limit: number,
): Promise<boolean> {
  if (limit <= 0) return false;
  const { rows } = await q.query(
    `INSERT INTO daily_usage (account_id, day, what, used) VALUES ($1, (now() AT TIME ZONE 'utc')::date, $2, 1)
     ON CONFLICT (account_id, day, what) DO UPDATE SET used = daily_usage.used + 1 WHERE daily_usage.used < $3
     RETURNING used`,
    [accountId, what, limit],
  );
  return rows.length === 1;
}

export async function dailyUsed(q: Queryable, accountId: string, what: string): Promise<number> {
  const { rows } = await q.query<{ used: number }>(
    "SELECT used FROM daily_usage WHERE account_id = $1 AND what = $2 AND day = (now() AT TIME ZONE 'utc')::date",
    [accountId, what],
  );
  return Number(rows[0]?.used ?? 0);
}

export async function pruneDailyUsage(q: Queryable): Promise<void> {
  await q.query("DELETE FROM daily_usage WHERE day < (now() AT TIME ZONE 'utc')::date - 30", []);
}

// ---- Rewards for reports ----

export interface TokenReward {
  id: string;
  accountId: string;
  address: string;
  kind: string;
  target: string;
  amountRaw: bigint;
  txHash: string | null;
  createdAt: Date;
}

/**
 * Record a reward for every verified report that has none, if it was the one that first put an
 * address or site on the threat list. Reporting a known scam again, from another wallet or
 * through another of its transactions, adds nothing to the list and earns nothing. Safe to repeat.
 */
export async function grantReportRewards(q: Queryable, token: string, amountRaw: bigint): Promise<number> {
  if (amountRaw <= 0n) return 0;
  const { rows } = await q.query(
    `INSERT INTO token_rewards (token, report_id, chain_id, kind, target, account_id, amount_raw)
     SELECT $1, f.id, f.chain_id, f.kind, f.target, f.account_id, $2::numeric
     FROM threat_reports f
     WHERE f.status = 'verified' AND EXISTS (
       SELECT 1 FROM threat_entries e WHERE e.report_id = f.id AND e.delisted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM threat_entries o WHERE o.kind = e.kind AND o.value = e.value AND o.id < e.id))
     ON CONFLICT DO NOTHING RETURNING id`,
    [token.toLowerCase(), big(amountRaw)],
  );
  return rows.length;
}

const REWARDS = `SELECT r.id, r.account_id, a.address, r.kind, r.target, r.amount_raw::text AS amount, r.tx_hash, r.created_at
  FROM token_rewards r JOIN accounts a ON a.id = r.account_id`;
interface RewardRow {
  id: string;
  account_id: string;
  address: TokenReward["address"];
  kind: TokenReward["kind"];
  target: string;
  amount: string;
  tx_hash: string | null;
  created_at: Date;
}

const toReward = (r: RewardRow): TokenReward => ({
  id: r.id,
  accountId: r.account_id,
  address: r.address,
  kind: r.kind,
  target: r.target,
  amountRaw: BigInt(r.amount),
  txHash: r.tx_hash,
  createdAt: new Date(r.created_at),
});

export async function listAccountRewards(
  q: Queryable,
  accountId: string,
  limit: number,
): Promise<TokenReward[]> {
  const { rows } = await q.query<RewardRow>(
    `${REWARDS} WHERE r.account_id = $1 ORDER BY r.created_at DESC LIMIT $2`,
    [accountId, limit],
  );
  return rows.map(toReward);
}

export async function listUnpaidRewards(q: Queryable, limit: number): Promise<TokenReward[]> {
  const { rows } = await q.query<RewardRow>(
    `${REWARDS} WHERE r.paid_at IS NULL ORDER BY r.created_at LIMIT $1`,
    [limit],
  );
  return rows.map(toReward);
}

/** Record the transaction that paid these rewards. Already paid ones are left as they are. */
export async function markRewardsPaid(q: Queryable, ids: string[], txHash: string): Promise<number> {
  const { rows } = await q.query(
    "UPDATE token_rewards SET tx_hash = $2, paid_at = now() WHERE id = ANY($1::uuid[]) AND paid_at IS NULL RETURNING id",
    [ids, txHash.toLowerCase()],
  );
  return rows.length;
}

// ---- Burns ----

export interface TokenBurn {
  txHash: string;
  weekStart: string;
  amountRaw: bigint;
}

export async function recordBurn(
  q: Queryable,
  token: string,
  b: { txHash: string; weekStart: string; amountRaw: bigint },
): Promise<boolean> {
  const { rows } = await q.query(
    "INSERT INTO token_burns (tx_hash, token, week_start, amount_raw) VALUES ($1, $2, $3::date, $4) ON CONFLICT DO NOTHING RETURNING tx_hash",
    [b.txHash.toLowerCase(), token.toLowerCase(), b.weekStart, big(b.amountRaw)],
  );
  return rows.length === 1;
}

export async function listBurns(q: Queryable, token: string, limit: number): Promise<TokenBurn[]> {
  const { rows } = await q.query<{ tx_hash: string; week: string; amount: string }>(
    `SELECT tx_hash, week_start::text AS week, amount_raw::text AS amount FROM token_burns
     WHERE token = $1 ORDER BY week_start DESC, created_at DESC LIMIT $2`,
    [token.toLowerCase(), limit],
  );
  return rows.map((r) => ({ txHash: r.tx_hash, weekStart: r.week, amountRaw: BigInt(r.amount) }));
}
