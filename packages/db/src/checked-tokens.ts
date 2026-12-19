import type { Queryable } from "./db.js";

const PLAIN_SYMBOL = /^[A-Za-z0-9$_+-]{1,16}$/;

/** Counts one more check of a token that is already on the list. False if it is not. */
export async function countTokenCheck(q: Queryable, address: string): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE checked_tokens SET times = times + 1, checked_hour = date_trunc('hour', now())
     WHERE address = $1 RETURNING address`,
    [address.toLowerCase()],
  );
  return rows.length === 1;
}

/** Puts a token on the list. Names are free text set by strangers: links and lookalike letters are left out. */
export async function addCheckedToken(q: Queryable, address: string, symbol: string): Promise<void> {
  await q.query(
    `INSERT INTO checked_tokens (address, symbol) VALUES ($1, $2)
     ON CONFLICT (address) DO UPDATE SET times = checked_tokens.times + 1, checked_hour = EXCLUDED.checked_hour`,
    [address.toLowerCase(), PLAIN_SYMBOL.test(symbol) ? symbol : null],
  );
}

export interface CheckedToken {
  address: string;
  symbol: string | null;
  times: number;
  checkedHour: Date;
  listed: boolean;
}

/** Tokens on the threat list first, then the latest. Read against the list of this moment, so no old verdict shows. */
export async function listCheckedTokens(q: Queryable, limit = 20): Promise<CheckedToken[]> {
  const { rows } = await q.query<{
    address: string;
    symbol: string | null;
    times: number;
    checked_hour: Date;
    listed: boolean;
  }>(
    `SELECT c.address, c.symbol, c.times, c.checked_hour, t.id IS NOT NULL AS listed
     FROM checked_tokens c
     LEFT JOIN threat_entries t ON t.kind = 'address' AND t.value = c.address AND t.delisted_at IS NULL
     WHERE c.checked_hour > now() - interval '30 days'
     ORDER BY listed DESC, c.checked_hour DESC, c.address
     LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    address: r.address,
    symbol: r.symbol,
    times: r.times,
    checkedHour: new Date(r.checked_hour),
    listed: r.listed,
  }));
}

export async function pruneCheckedTokens(q: Queryable): Promise<void> {
  await q.query("DELETE FROM checked_tokens WHERE checked_hour < now() - interval '30 days'", []);
}
