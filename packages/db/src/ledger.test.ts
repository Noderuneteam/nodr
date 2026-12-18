import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "./db.js";
import {
  InsufficientCreditError,
  credit,
  ensureAccount,
  getBalance,
  recordDeposit,
  reserve,
  settle,
} from "./ledger.js";
import { insertPriceSample, latestPrice, priceForBlock } from "./prices.js";
import { createTestDb } from "./testing.js";

const ALICE = "0x00000000000000000000000000000000000A11CE";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  await db.close();
});

describe("ledger", () => {
  it("normalises addresses and reuses accounts", async () => {
    const a = await ensureAccount(db, ALICE);
    const b = await ensureAccount(db, ALICE.toLowerCase());
    expect(a).toBe(b);
    await expect(ensureAccount(db, "0x123")).rejects.toThrow();
  });

  it("credits exactly once per idempotency key", async () => {
    const id = await ensureAccount(db, ALICE);
    expect(await credit(db, { accountId: id, kind: "refund", amount: 5_000_000n, key: "k1" })).toBe(true);
    expect(await credit(db, { accountId: id, kind: "refund", amount: 5_000_000n, key: "k1" })).toBe(false);
    expect(await getBalance(db, id)).toBe(5_000_000n);
  });

  it("is append-only", async () => {
    const id = await ensureAccount(db, ALICE);
    await credit(db, { accountId: id, kind: "refund", amount: 1n, key: "k" });
    await expect(db.query("UPDATE ledger_entries SET amount_micro = 999", [])).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM ledger_entries WHERE id > $1", [0])).rejects.toThrow(/append-only/);
    expect(await getBalance(db, id)).toBe(1n);
  });

  it("rejects entries whose sign does not match their kind", async () => {
    const id = await ensureAccount(db, ALICE);
    await expect(
      db.query(
        "INSERT INTO ledger_entries (account_id, kind, amount_micro, idempotency_key) VALUES ($1, 'deposit', -5, 'bad')",
        [id],
      ),
    ).rejects.toThrow();
  });

  it("reserves, settles, and refunds the unused part", async () => {
    const id = await ensureAccount(db, ALICE);
    await credit(db, { accountId: id, kind: "refund", amount: 10_000_000n, key: "seed" });

    const r = await reserve(db, { accountId: id, amount: 5_700_000n, purpose: "gpu", key: "job-1" });
    expect(await getBalance(db, id)).toBe(4_300_000n);

    // same key -> same reservation, no second hold
    expect(await reserve(db, { accountId: id, amount: 5_700_000n, purpose: "gpu", key: "job-1" })).toBe(r);
    expect(await getBalance(db, id)).toBe(4_300_000n);

    expect(await settle(db, r, 2_010_000n)).toEqual({ charged: 2_010_000n });
    expect(await getBalance(db, id)).toBe(7_990_000n);

    // settling twice changes nothing
    expect(await settle(db, r, 9_999_999n)).toEqual({ charged: 2_010_000n });
    expect(await getBalance(db, id)).toBe(7_990_000n);
  });

  it("caps the charge at the reserved amount", async () => {
    const id = await ensureAccount(db, ALICE);
    await credit(db, { accountId: id, kind: "refund", amount: 3_000_000n, key: "seed" });
    const r = await reserve(db, { accountId: id, amount: 1_000_000n, purpose: "ai", key: "a" });
    expect(await settle(db, r, 5_000_000n)).toEqual({ charged: 1_000_000n });
    expect(await getBalance(db, id)).toBe(2_000_000n);
  });

  it("refuses to reserve more than the balance", async () => {
    const id = await ensureAccount(db, ALICE);
    await credit(db, { accountId: id, kind: "refund", amount: 1_000_000n, key: "seed" });
    await expect(
      reserve(db, { accountId: id, amount: 1_000_001n, purpose: "ai", key: "x" }),
    ).rejects.toBeInstanceOf(InsufficientCreditError);
    expect(await getBalance(db, id)).toBe(1_000_000n);
  });

  it("records each on-chain deposit exactly once", async () => {
    const deposit = {
      chainId: 46630,
      txHash: "0xABC0000000000000000000000000000000000000000000000000000000000001",
      logIndex: 3,
      blockNumber: 123n,
      asset: "USDG" as const,
      payer: ALICE,
      amountRaw: 25_000_000n,
      usdMicro: 25_000_000n,
    };
    const first = await recordDeposit(db, deposit);
    const second = await recordDeposit(db, { ...deposit, txHash: deposit.txHash.toLowerCase() });
    expect(first.credited).toBe(true);
    expect(second.credited).toBe(false);
    expect(await getBalance(db, first.accountId)).toBe(25_000_000n);
  });

  it("never hands one account's reservation to another account using the same key", async () => {
    const a = await ensureAccount(db, "0x00000000000000000000000000000000000000a1");
    const b = await ensureAccount(db, "0x00000000000000000000000000000000000000b2");
    await credit(db, { accountId: a, kind: "refund", amount: 50_000_000n, key: "seed-a" });
    const ra = await reserve(db, { accountId: a, amount: 50_000_000n, purpose: "gpu", key: "job-123" });
    await expect(
      reserve(db, { accountId: b, amount: 50_000_000n, purpose: "gpu", key: "job-123" }),
    ).rejects.toBeInstanceOf(InsufficientCreditError);
    expect(await reserve(db, { accountId: a, amount: 50_000_000n, purpose: "gpu", key: "job-123" })).toBe(ra);
  });

  it("refuses a negative adjustment that would overdraw the account", async () => {
    const id = await ensureAccount(db, "0x00000000000000000000000000000000000000c3");
    await credit(db, { accountId: id, kind: "refund", amount: 10n, key: "seed" });
    await expect(
      db.tx((q) => credit(q, { accountId: id, kind: "adjustment", amount: -11n, key: "adj-1" })),
    ).rejects.toBeInstanceOf(InsufficientCreditError);
    expect(
      await db.tx((q) => credit(q, { accountId: id, kind: "adjustment", amount: -10n, key: "adj-2" })),
    ).toBe(true);
    expect(await getBalance(db, id)).toBe(0n);
  });

  it("stores an unpriced deposit without crediting it", async () => {
    const r = await recordDeposit(db, {
      chainId: 4663,
      txHash: "0x" + "ab".repeat(32),
      logIndex: 0,
      blockNumber: 5n,
      asset: "ETH",
      payer: "0x00000000000000000000000000000000000000d4",
      amountRaw: 10n ** 18n,
      usdMicro: null,
    });
    expect(r.credited).toBe(false);
    expect(await getBalance(db, r.accountId)).toBe(0n);
  });
});

describe("priceForBlock", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await db.close();
  });

  it("uses a recent earlier sample, else the lower neighbour, else waits", async () => {
    expect(await priceForBlock(db, 1, 100n, 10n)).toBeNull();
    await insertPriceSample(db, 1, 95n, 3_000n);
    expect(await priceForBlock(db, 1, 100n, 10n)).toBeNull(); // recent, but nobody knows yet whether it was falling
    expect(await priceForBlock(db, 1, 200n, 10n)).toBeNull(); // old sample, nothing after
    await insertPriceSample(db, 1, 250n, 2_000n);
    expect(await priceForBlock(db, 1, 200n, 10n)).toBe(2_000n); // lower of 3000 and 2000
    expect(await priceForBlock(db, 1, 100n, 10n)).toBe(2_000n); // the sampler was down: the next one counts
    expect(await latestPrice(db, 1, 60)).toBe(2_000n);
    expect(await latestPrice(db, 2, 60)).toBeNull();
    await insertPriceSample(db, 1, 300n, 9_000n);
    expect(await priceForBlock(db, 1, 260n, 100n)).toBe(2_000n); // recent earlier sample wins over a later spike
    expect(await priceForBlock(db, 1, 90n, 10n)).toBe(3_000n); // before all samples, first one is close
    expect(await priceForBlock(db, 1, 10n, 10n)).toBeNull(); // before all samples, too far
  });
});
