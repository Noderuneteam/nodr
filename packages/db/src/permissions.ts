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

/** Every address that was ever allowed to take one of these tokens, the common ones first. */
export async function spendersOf(q: Queryable, tokens: string[], limit: number): Promise<SpenderCount[]> {
  const { rows } = await q.query<{ token: string; spender: string; seen: string }>(
    `SELECT token, spender, seen::text AS seen FROM token_spenders
     WHERE token = ANY($1::text[]) ORDER BY seen DESC, token, spender LIMIT $2`,
    [tokens.map((t) => t.toLowerCase()), limit],
  );
  return rows.map((r) => ({ token: r.token, spender: r.spender, seen: Number(r.seen) }));
}
