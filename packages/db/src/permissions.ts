import type { Db, Queryable } from "./db.js";

/** One token and one address that was allowed to take it, with how often that was seen. */
export interface SpenderCount {
  token: string;
  spender: string;
  seen: number;
}

export interface PermissionCoverage {
  fromBlock: bigint;
  toBlock: bigint;
}

export async function permissionCoverage(q: Queryable, chainId: number): Promise<PermissionCoverage | null> {
  const { rows } = await q.query<{ from_block: string; to_block: string }>(
    `SELECT from_block::text AS from_block, to_block::text AS to_block
     FROM permission_coverage WHERE chain_id = $1`,
    [chainId],
  );
  return rows[0] ? { fromBlock: BigInt(rows[0].from_block), toBlock: BigInt(rows[0].to_block) } : null;
}

/**
 * Adds what [fromBlock, toBlock] held. The range must touch the stretch that was read before, so the
 * stretch never has a hole. False when it does not touch (somebody else moved it): nothing is written.
 */
export async function addSpenders(
  db: Db,
  chainId: number,
  range: PermissionCoverage,
  counts: SpenderCount[],
): Promise<boolean> {
  return db.tx(async (q) => {
    const moved = await q.query(
      `INSERT INTO permission_coverage AS c (chain_id, from_block, to_block) VALUES ($1, $2, $3)
       ON CONFLICT (chain_id) DO UPDATE
         SET from_block = LEAST(c.from_block, EXCLUDED.from_block),
             to_block = GREATEST(c.to_block, EXCLUDED.to_block)
         WHERE EXCLUDED.from_block = c.to_block + 1 OR EXCLUDED.to_block = c.from_block - 1
       RETURNING chain_id`,
      [chainId, range.fromBlock.toString(), range.toBlock.toString()],
    );
    if (moved.rows.length === 0) return false;
    if (counts.length === 0) return true;
    const lists = [
      counts.map((c) => c.token.toLowerCase()),
      counts.map((c) => c.spender.toLowerCase()),
      counts.map((c) => c.seen),
    ];
    await q.query(
      `INSERT INTO token_spenders AS s (token, spender, seen)
       SELECT token, spender, sum(seen) FROM unnest($1::text[], $2::text[], $3::bigint[]) AS u(token, spender, seen)
       GROUP BY token, spender ORDER BY token, spender
       ON CONFLICT (token, spender) DO UPDATE SET seen = s.seen + EXCLUDED.seen`,
      lists,
    );
    await q.query(
      `INSERT INTO permission_tokens AS t (token, seen)
       SELECT token, sum(seen) FROM unnest($1::text[], $2::bigint[]) AS u(token, seen)
       GROUP BY token ORDER BY token
       ON CONFLICT (token) DO UPDATE SET seen = t.seen + EXCLUDED.seen`,
      [lists[0], lists[2]],
    );
    return true;
  });
}

/** The tokens people give permissions for most, and how many there are in all. */
export async function permissionTokens(
  q: Queryable,
  limit: number,
): Promise<{ tokens: string[]; total: number }> {
  const { rows } = await q.query<{ token: string }>(
    "SELECT token FROM permission_tokens ORDER BY seen DESC, token LIMIT $1",
    [limit],
  );
  const all = await q.query<{ n: string }>("SELECT count(*)::text AS n FROM permission_tokens", []);
  return { tokens: rows.map((r) => r.token), total: Number(all.rows[0]!.n) };
}

/**
 * The addresses that were ever allowed to take one of these tokens. Anyone can make a token with
 * thousands of fake permissions and send it around, so a token gets at most `perToken` places, and
 * when `limit` is short every token gets its first ones before any token gets more. Addresses on the
 * threat list come first. `cut` says that some were left out.
 */
export async function spendersOf(
  q: Queryable,
  tokens: string[],
  limit: number,
  perToken = limit,
): Promise<{ pairs: SpenderCount[]; cut: boolean }> {
  const { rows } = await q.query<{ token: string; spender: string; seen: string; found: string }>(
    `WITH ranked AS (
       SELECT s.token, s.spender, s.seen, count(*) OVER () AS found,
              row_number() OVER (
                PARTITION BY s.token ORDER BY (t.value IS NOT NULL) DESC, s.seen DESC, s.spender
              ) AS place
       FROM token_spenders s
       LEFT JOIN (
         SELECT DISTINCT value FROM threat_entries WHERE kind = 'address' AND delisted_at IS NULL
       ) t ON t.value = s.spender
       WHERE s.token = ANY($1::text[])
     )
     SELECT token, spender, seen::text AS seen, found::text AS found FROM ranked
     WHERE place <= $3 ORDER BY place, seen DESC, token LIMIT $2`,
    [tokens.map((t) => t.toLowerCase()), limit, perToken],
  );
  return {
    pairs: rows.map((r) => ({ token: r.token, spender: r.spender, seen: Number(r.seen) })),
    cut: rows.length > 0 && Number(rows[0]!.found) > rows.length,
  };
}
