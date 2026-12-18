import pg from "pg";

/**
 * Thin SQL layer shared by production (node-postgres) and tests (PGlite).
 * Plain parameterised SQL keeps money logic easy to audit.
 * bigint values are always read as text (`::text`) and parsed with BigInt().
 */
export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createPgDb(connectionString: string): Db {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    statement_timeout: 15_000,
    idleTimeoutMillis: 30_000,
  });
  // A connection that drops while idle is reported here. Without a listener Node ends the process; the
  // pool has already thrown that connection away, and the next query opens a new one.
  pool.on("error", (err) => console.error(`database connection lost: ${err.message}`));
  return {
    async query(text, params) {
      const res = await pool.query(text, params as unknown[]);
      return { rows: res.rows };
    },
    async tx(fn) {
      const client = await pool.connect();
      // If ROLLBACK itself fails the connection is suspect: destroy it instead of
      // returning it to the pool, and keep the original error as the one thrown.
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const result = await fn({
          async query(text, params) {
            const res = await client.query(text, params as unknown[]);
            return { rows: res.rows };
          },
        });
        await client.query("COMMIT");
        return result;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackErr) {
          broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
        }
        throw err;
      } finally {
        client.release(broken);
      }
    },
    async close() {
      await pool.end();
    },
  };
}

/** Bind a bigint as a SQL parameter without precision loss. */
export const big = (v: bigint): string => v.toString();
