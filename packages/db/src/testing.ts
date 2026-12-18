import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { createPgDb, type Db, type Queryable } from "./db.js";
import { migrate } from "./migrate.js";

/**
 * Fresh, migrated database for one test. Not exported from the package entry point.
 *
 * By default an in-process PGlite. With NODERUNE_TEST_PG_URL set (a superuser URL
 * of a disposable server), each call creates its own real Postgres database and
 * drops it on close, so the same tests also run on the production engine and driver.
 */
export async function createTestDb(): Promise<Db> {
  const serverUrl = process.env.NODERUNE_TEST_PG_URL;
  return serverUrl ? createRealTestDb(serverUrl) : createPgliteTestDb();
}

async function createPgliteTestDb(): Promise<Db> {
  const pgl = new PGlite();
  const wrap = (exec: Pick<PGlite, "query" | "exec">): Queryable => ({
    async query(text, params) {
      // Multi-statement SQL (migrations) cannot be parameterised; route it to exec().
      if (!params || params.length === 0) {
        const results = await exec.exec(text);
        const last = results[results.length - 1];
        return { rows: (last?.rows ?? []) as never[] };
      }
      const res = await exec.query(text, params as unknown[]);
      return { rows: res.rows as never[] };
    },
  });
  const db: Db = {
    ...wrap(pgl),
    async tx(fn) {
      return pgl.transaction(async (t) => fn(wrap(t as unknown as Pick<PGlite, "query" | "exec">)));
    },
    async close() {
      await pgl.close();
    },
  };
  await migrate(db);
  return db;
}

async function createRealTestDb(serverUrl: string): Promise<Db> {
  const name = `noderune_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const inner = createPgDb(url.toString());
  await migrate(inner);
  return {
    ...inner,
    async close() {
      await inner.close();
      const dropper = new pg.Client({ connectionString: serverUrl });
      await dropper.connect();
      await dropper.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await dropper.end();
    },
  };
}
