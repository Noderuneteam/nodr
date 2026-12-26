import { afterEach, beforeEach, expect, it } from "vitest";
import { permissionCoverage, permissionTokens, spendersOf, addSpenders, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { RangeRefusedError } from "@noderune/privacy";
import { countSpenders, indexPermissions, type PermissionSource } from "./permissions.js";

const CHAIN = 4663;
const A = `0x${"aa".repeat(20)}`;
const B = `0x${"bb".repeat(20)}`;
const APP = `0x${"11".repeat(20)}`;

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  await db.close();
});

/** One permission in every tenth block; refuses ranges above `most`. */
function chain(head: bigint, most = 1_000_000n) {
  const s: PermissionSource & { head: bigint; down: boolean; read: [bigint, bigint][] } = {
    head,
    down: false,
    read: [],
    targetBlock: async () => s.head,
    async spenders(from, to) {
      if (s.down) throw new Error("rpc down");
      if (to - from + 1n > most) throw new RangeRefusedError("too much");
      s.read.push([from, to]);
      const logs = [];
      for (let b = from; b <= to; b++)
        if (b % 10n === 0n) logs.push({ token: b % 20n ? A : B, spender: APP });
      return countSpenders(logs);
    },
  };
  return s;
}
const total = async () => (await spendersOf(db, [A, B], 100)).pairs.reduce((n, r) => n + r.seen, 0);

it("reads every block exactly once, from the newest back to the first", async () => {
  const source = chain(999n, 100n);
  const pace = { blocks: 400n };
  let done = false;
  for (let i = 0; i < 20 && !done; i++)
    ({ done } = await indexPermissions({
      db,
      chainId: CHAIN,
      source,
      pace,
      maxWindow: 400n,
      minWindow: 10n,
    }));
  expect(done).toBe(true);
  expect(await permissionCoverage(db, CHAIN)).toEqual({ fromBlock: 0n, toBlock: 999n });
  expect(await total()).toBe(100);
  const sorted = [...source.read].sort((a, b) => Number(a[0] - b[0]));
  sorted.forEach(([from], i) => expect(from).toBe(i ? sorted[i - 1]![1] + 1n : 0n));
  // Nothing new: nothing is read again.
  const before = source.read.length;
  await indexPermissions({ db, chainId: CHAIN, source, pace });
  expect(source.read.length).toBe(before);
});

it("reads new blocks before old ones, and never leaves a hole after a failure", async () => {
  const source = chain(10_000n);
  const run = () =>
    indexPermissions({ db, chainId: CHAIN, source, pace: { blocks: 100n }, maxWindow: 100n, olderReads: 1 });
  await run();
  expect(await permissionCoverage(db, CHAIN)).toEqual({ fromBlock: 9_801n, toBlock: 10_000n });
  source.head = 10_250n;
  source.down = true;
  await expect(run()).rejects.toThrow("rpc down");
  expect(await permissionCoverage(db, CHAIN)).toEqual({ fromBlock: 9_801n, toBlock: 10_000n });
  source.down = false;
  source.read.length = 0;
  await run();
  expect(source.read[0]).toEqual([10_001n, 10_100n]);
  expect(await permissionCoverage(db, CHAIN)).toEqual({ fromBlock: 9_701n, toBlock: 10_250n });
});

it("does not make a range smaller because of an outage", async () => {
  const source = chain(5_000n);
  source.down = true;
  const pace = { blocks: 1_000n };
  await expect(indexPermissions({ db, chainId: CHAIN, source, pace })).rejects.toThrow("rpc down");
  expect(pace.blocks).toBe(1_000n);
});

it("refuses a range that does not touch what was read, or was read already", async () => {
  const one = [{ token: A, spender: APP, seen: 1 }];
  expect(await addSpenders(db, CHAIN, { fromBlock: 100n, toBlock: 200n }, one)).toBe(true);
  expect(await addSpenders(db, CHAIN, { fromBlock: 300n, toBlock: 400n }, one)).toBe(false);
  expect(await addSpenders(db, CHAIN, { fromBlock: 100n, toBlock: 200n }, one)).toBe(false);
  expect(await total()).toBe(1);
  expect(await addSpenders(db, CHAIN, { fromBlock: 201n, toBlock: 300n }, one)).toBe(true);
  expect(await permissionTokens(db, 10)).toEqual({ tokens: [A], total: 1 });
  expect(await total()).toBe(2);
});
