import { afterEach, beforeEach, expect, it } from "vitest";
import type { Address } from "viem";
import { addThreat, listCheckedTokens, pruneCheckedTokens, type Db } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { checkedTokens } from "./checked-tokens.js";

const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
let db: Db;
let time = 0;
beforeEach(async () => {
  db = await createTestDb();
  time = 0;
});
afterEach(() => db.close());

it("counts a visitor once an hour", async () => {
  const note = checkedTokens(
    db,
    async () => "ABC",
    () => time,
  );
  await note("one", at(1));
  await note("one", at(1));
  expect((await listCheckedTokens(db))[0]!.times).toBe(1);
  await note("two", at(1));
  time += 3_600_000;
  await note("one", at(1));
  expect((await listCheckedTokens(db))[0]!.times).toBe(3);
});

it("leaves out contracts that are not tokens, and names that are not plain text", async () => {
  const names = [null, "", "Visit evil.example", "USDС", "US$D"];
  const note = checkedTokens(
    db,
    async (a) => names[Number(a)] ?? null,
    () => time,
  );
  for (let i = 0; i < names.length; i++) await note("one", at(i));
  const list = await listCheckedTokens(db);
  expect(list.map((t) => [t.address, t.symbol])).toEqual([
    [at(2), null],
    [at(3), null],
    [at(4), "US$D"],
  ]);
});

it("puts listed threats first, follows the threat list, and forgets after 30 days", async () => {
  const note = checkedTokens(
    db,
    async () => "ABC",
    () => time,
  );
  await note("one", at(1));
  await note("one", at(2));
  await db.query(
    "UPDATE checked_tokens SET checked_hour = checked_hour - interval '2 hours' WHERE address = $1",
    [at(2)],
  );
  expect((await listCheckedTokens(db)).map((t) => t.listed)).toEqual([false, false]);
  await addThreat(db, { kind: "address", value: at(2), reason: "test", source: "manual" });
  expect((await listCheckedTokens(db)).map((t) => [t.address, t.listed])).toEqual([
    [at(2), true],
    [at(1), false],
  ]);
  await db.query("UPDATE checked_tokens SET checked_hour = now() - interval '31 days' WHERE address = $1", [
    at(2),
  ]);
  expect(await listCheckedTokens(db)).toHaveLength(1);
  await pruneCheckedTokens(db);
  expect((await db.query("SELECT 1 FROM checked_tokens", [])).rows).toHaveLength(1);
});
