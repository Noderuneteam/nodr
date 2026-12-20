import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AiCallRefusedError,
  closeAiCall,
  createApiKey,
  findApiKey,
  listApiKeys,
  MAX_API_KEYS,
  MAX_OPEN_AI_CALLS,
  openAiCall,
  pruneAiCalls,
  releaseStaleAiCalls,
  revokeApiKey,
} from "./api-keys.js";
import { listLedger } from "./auth.js";
import type { Db } from "./db.js";
import { credit, ensureAccount, getBalance, InsufficientCreditError } from "./ledger.js";
import { createTestDb } from "./testing.js";

let db: Db;
let alice: string;
let bob: string;
let keyId: string;
const hash = (n: number) => n.toString(16).padStart(64, "0");
const key = (accountId: string, n: number, dailyLimitMicro = 1_000n) =>
  createApiKey(db, { accountId, name: "agent", keyHash: hash(n), hint: "abcd", dailyLimitMicro });
const open = (over: Partial<Parameters<typeof openAiCall>[1]> = {}) =>
  openAiCall(db, {
    keyId,
    accountId: alice,
    model: "m",
    holdMicro: 400n,
    everyoneDailyMicro: 1_000_000n,
    ...over,
  });
const used = (chargeMicro: bigint) => ({ chargeMicro, inputTokens: 10, outputTokens: 5 });
const refused = (reason: string) => ({ name: "Error", reason });

beforeEach(async () => {
  db = await createTestDb();
  alice = await ensureAccount(db, "0x00000000000000000000000000000000000A11CE");
  bob = await ensureAccount(db, "0x0000000000000000000000000000000000000B0B");
  await credit(db, { accountId: alice, kind: "deposit", amount: 10_000n, key: "a" });
  keyId = (await key(alice, 1))!;
});
afterEach(() => db.close());

describe("api keys", () => {
  it("finds a key by its hash until it is switched off, and only its owner can do that", async () => {
    expect(await findApiKey(db, hash(1))).toMatchObject({ keyId, accountId: alice, canRent: false });
    expect(await findApiKey(db, hash(2))).toBeNull();
    expect(await revokeApiKey(db, bob, keyId)).toBe(false);
    expect(await listApiKeys(db, bob)).toEqual([]);
    expect(await revokeApiKey(db, alice, keyId)).toBe(true);
    expect(await revokeApiKey(db, alice, keyId)).toBe(false);
    expect(await findApiKey(db, hash(1))).toBeNull();
    expect(await listApiKeys(db, alice)).toEqual([]);
    await expect(open()).rejects.toMatchObject(refused("revoked"));
  });

  it("allows a limited number per account", async () => {
    const more = await Promise.all(Array.from({ length: MAX_API_KEYS }, (_, i) => key(alice, i + 10)));
    expect(more.filter((id) => id === null)).toHaveLength(1);
  });
});

describe("paying for AI calls", () => {
  it("holds the most it can cost, charges what it did, and only once", async () => {
    const id = await open();
    expect(await getBalance(db, alice)).toBe(9_600n);
    expect((await listApiKeys(db, alice))[0]).toMatchObject({ usedTodayMicro: 400n, callsToday: 1 });
    expect(await closeAiCall(db, id, used(150n))).toBe(150n);
    expect(await closeAiCall(db, id, used(400n))).toBe(150n);
    expect(await closeAiCall(db, id, null)).toBe(150n);
    expect(await getBalance(db, alice)).toBe(9_850n);
    expect((await listApiKeys(db, alice))[0]).toMatchObject({ usedTodayMicro: 150n, callsToday: 1 });
  });

  it("never charges more than was held, and nothing without an answer", async () => {
    expect(await closeAiCall(db, await open(), used(9_999n))).toBe(400n);
    expect(await closeAiCall(db, await open(), null)).toBe(0n);
    expect(await getBalance(db, alice)).toBe(9_600n);
  });

  it("keeps to the key's limit even when calls arrive together", async () => {
    const r = await Promise.allSettled([open(), open(), open(), open()]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(2);
    for (const x of r) if (x.status === "rejected") expect(x.reason).toMatchObject(refused("key_limit"));
    // Another key of the same account has a limit of its own.
    keyId = (await key(alice, 2))!;
    await open();
  });

  it("starts over the next day", async () => {
    await closeAiCall(db, await open({ holdMicro: 1_000n }), used(1_000n));
    await expect(open()).rejects.toBeInstanceOf(AiCallRefusedError);
    await db.query("UPDATE ai_calls SET created_at = created_at - interval '1 day'");
    await open();
  });

  it("stops at the balance, at the total for everyone, and at too many at once", async () => {
    keyId = (await key(alice, 3, 1_000_000n))!;
    await expect(open({ holdMicro: 10_001n })).rejects.toBeInstanceOf(InsufficientCreditError);
    await expect(open({ everyoneDailyMicro: 399n })).rejects.toMatchObject(refused("closed"));
    for (let i = 0; i < MAX_OPEN_AI_CALLS; i++) await open({ holdMicro: 1n });
    await expect(open({ holdMicro: 1n })).rejects.toMatchObject(refused("busy"));
    // Nobody pays with another account's money.
    await expect(open({ accountId: bob })).rejects.toMatchObject(refused("revoked"));
  });

  it("gives back what was held for answers that never came", async () => {
    const id = await open();
    expect(await releaseStaleAiCalls(db, 600)).toBe(0);
    await db.query("UPDATE ai_calls SET created_at = now() - interval '11 minutes'");
    expect(await releaseStaleAiCalls(db, 600)).toBe(1);
    expect(await getBalance(db, alice)).toBe(10_000n);
    // The answer arrives after all: too late to charge.
    expect(await closeAiCall(db, id, used(100n))).toBe(0n);
    expect(await getBalance(db, alice)).toBe(10_000n);
  });

  it("shows one line per day in the list of movements", async () => {
    await closeAiCall(db, await open({ holdMicro: 100n }), used(30n));
    await closeAiCall(db, await open({ holdMicro: 100n }), used(20n));
    await closeAiCall(db, await open({ holdMicro: 100n }), null);
    const lines = await listLedger(db, alice, 10);
    expect(lines.map((l) => [l.kind, l.amountMicro])).toEqual([
      ["ai", -50n],
      ["deposit", 10_000n],
    ]);
    expect(await listLedger(db, bob, 10)).toEqual([]);
  });

  it("forgets calls after a month without touching the money", async () => {
    await closeAiCall(db, await open(), used(30n));
    await db.query("UPDATE ai_calls SET closed_at = now() - interval '31 days'");
    await pruneAiCalls(db);
    expect((await db.query("SELECT 1 FROM ai_calls")).rows).toEqual([]);
    expect(await getBalance(db, alice)).toBe(9_970n);
    expect((await listLedger(db, alice, 10))[0]).toMatchObject({ kind: "ai", amountMicro: -30n });
  });
});
