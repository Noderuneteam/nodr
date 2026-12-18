import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSession, ensureAccount, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { loadPerksConfig } from "@noderune/core";
import { nextGapSeconds, sampleHolders } from "./holders.js";

const token = loadPerksConfig({
  TOKEN_ADDRESS: "0x7777777777777777777777777777777777777777",
  TOKEN_HOLDER_MIN: "1",
}).token!;

describe("holder samples", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(() => db.close());
  const signedIn = async (i: number) => {
    const accountId = await ensureAccount(db, `0x${i.toString(16).padStart(40, "0")}`);
    await createSession(db, { accountId, tokenHash: `h${i}`, ttlSeconds: 1000, userAgent: null });
    return accountId;
  };
  const stored = async () =>
    (await db.query<{ n: string }>("SELECT count(*)::text AS n FROM holder_samples")).rows[0]!.n;

  it("samples signed-in wallets only, and not before it is time", async () => {
    await signedIn(1);
    await ensureAccount(db, `0x${"b".repeat(40)}`);
    const asked: string[][] = [];
    const deps = {
      db,
      token,
      head: async () => 9n,
      balances: async (a: string[]) => (asked.push(a), a.map(() => 5n)),
    };
    expect(await sampleHolders(deps, 60)).toBe(true);
    expect(await sampleHolders(deps, 60)).toBe(false);
    expect(asked).toEqual([[`0x${"1".padStart(40, "0")}`]]);
    expect(await stored()).toBe("1");
  });

  it("leaves sampling to one copy", async () => {
    await signedIn(1);
    let release = () => {};
    const slow = new Promise<void>((r) => (release = r));
    const deps = { db, token, head: async () => 9n };
    const one = sampleHolders(
      { ...deps, holder: "one", balances: async (a) => (await slow, a.map(() => 5n)) },
      60,
    );
    while ((await db.query("SELECT 1 FROM worker_leases")).rows.length === 0);
    expect(await sampleHolders({ ...deps, holder: "two", balances: async (a) => a.map(() => 5n) }, 60)).toBe(
      false,
    );
    release();
    expect(await one).toBe(true);
    expect(await stored()).toBe("1");
  });

  it("stores nothing when part of the balances could not be read", async () => {
    const first = await signedIn(1);
    await db.query(
      `WITH a AS (INSERT INTO accounts (address) SELECT '0x' || lpad(to_hex(i), 40, '0') FROM generate_series(2, 401) i RETURNING id)
       INSERT INTO sessions (account_id, token_hash, expires_at) SELECT id, 't' || id, (SELECT max(expires_at) FROM sessions WHERE account_id = $1) FROM a`,
      [first],
    );
    let calls = 0;
    const balances = async (a: string[], block: bigint) => {
      expect(block).toBe(9n);
      if (++calls === 2) throw new Error("rpc");
      return a.map(() => 5n);
    };
    await expect(sampleHolders({ db, token, head: async () => 9n, balances }, 60)).rejects.toThrow("rpc");
    expect((await db.query("SELECT 1 FROM holder_sample_runs")).rows).toHaveLength(0);
  });

  it("picks an unpredictable gap of 40 to 80 minutes", () => {
    expect(nextGapSeconds(() => 0)).toBe(2_400);
    expect(nextGapSeconds(() => 0.9999)).toBeLessThan(4_800);
  });
});
