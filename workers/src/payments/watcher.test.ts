import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Address } from "viem";
import {
  ensureAccount,
  getBalance,
  insertPriceSample,
  paymentCursorName,
  readCursor,
  type Db,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import {
  InvalidLogError,
  isRangeError,
  tick,
  type PaymentLog,
  type PaymentSource,
  type WatcherOptions,
} from "./watcher.js";

const RECEIVER = "0x1111111111111111111111111111111111111111" as Address;
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address;
const ALICE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
const BOB = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
const PRICE = 3_000_000_000n; // $3,000 per ETH in micro-dollars

const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;

function usdgLog(from: Address, amount: bigint, block: bigint, n: number): PaymentLog {
  return {
    kind: "USDG",
    emitter: USDG,
    beneficiary: from,
    amount,
    blockNumber: block,
    txHash: hash(n),
    logIndex: 0,
    removed: false,
  };
}
function ethLog(beneficiary: Address, amount: bigint, block: bigint, n: number): PaymentLog {
  return {
    kind: "ETH",
    emitter: RECEIVER,
    beneficiary,
    amount,
    blockNumber: block,
    txHash: hash(n),
    logIndex: 1,
    removed: false,
  };
}

class FakeSource implements PaymentSource {
  agentWalletOwner?: (address: Address) => Promise<Address | null>;
  target = 100n;
  head = 120n;
  logs: PaymentLog[] = [];
  price: bigint | Error = PRICE;
  maxRange: bigint | null = null;
  calls: Array<[bigint, bigint]> = [];
  receiptCalls: bigint[] = [];

  async getTargetBlock() {
    return this.target;
  }
  async getPaymentLogs(from: bigint, to: bigint) {
    this.calls.push([from, to]);
    if (this.maxRange !== null && to - from + 1n > this.maxRange)
      throw new Error("query exceeds max block range");
    return this.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to);
  }
  async getPaymentLogsFromReceipts(block: bigint) {
    this.receiptCalls.push(block);
    return this.logs.filter((l) => l.blockNumber === block);
  }
  async sampleEthPrice() {
    if (this.price instanceof Error) throw this.price;
    return { blockNumber: this.head, priceMicro: this.price };
  }
}

describe("payments watcher", () => {
  let db: Db;
  let source: FakeSource;
  const opts = (): WatcherOptions => ({
    db,
    source,
    chainId: 4663,
    receiver: RECEIVER,
    usdg: USDG,
    startBlock: 10n,
    maxChunk: 1000n,
  });
  const balanceOf = async (a: Address) => getBalance(db, await ensureAccount(db, a));

  beforeEach(async () => {
    db = await createTestDb();
    source = new FakeSource();
  });
  afterEach(async () => {
    await db.close();
  });

  it("credits USDG to the sender and ETH to the beneficiary", async () => {
    await insertPriceSample(db, 4663, 25n, PRICE);
    source.logs = [usdgLog(ALICE, 25_000_000n, 20n, 1), ethLog(BOB, 10n ** 16n, 30n, 2)];
    const r = await tick(opts());
    expect(r).toMatchObject({ fromBlock: 10n, toBlock: 100n, deposits: 2, credited: 2 });
    expect(await balanceOf(ALICE)).toBe(25_000_000n);
    expect(await balanceOf(BOB)).toBe(30_000_000n); // 0.01 ETH at $3,000
    expect(await readCursor(db, paymentCursorName(4663, RECEIVER))).toBe(100n);
  });

  it("credits the owner of an agent wallet, and waits when it can't ask who that is", async () => {
    const WALLET = "0xcccccccccccccccccccccccccccccccccccccccc" as Address;
    await insertPriceSample(db, 4663, 25n, PRICE);
    source.logs = [
      usdgLog(WALLET, 3_000_000n, 20n, 1),
      ethLog(WALLET, 10n ** 16n, 21n, 2),
      usdgLog(ALICE, 1_000_000n, 22n, 3),
    ];
    source.agentWalletOwner = async () => {
      throw new Error("down");
    };
    await expect(tick(opts())).rejects.toThrow("down");
    expect(await readCursor(db, paymentCursorName(4663, RECEIVER))).toBeNull();
    source.agentWalletOwner = async (a) => (a === WALLET ? BOB : null);
    await tick(opts());
    expect(await balanceOf(BOB)).toBe(33_000_000n);
    expect(await balanceOf(WALLET)).toBe(0n);
    expect(await balanceOf(ALICE)).toBe(1_000_000n);
  });

  it("credits exactly once when the same range is replayed", async () => {
    source.logs = [usdgLog(ALICE, 5_000_000n, 20n, 1)];
    await tick(opts());
    // Simulate a crash before the cursor moved: rewind by deleting it, then run again.
    await db.query("DELETE FROM watcher_cursors");
    await tick(opts());
    expect(await balanceOf(ALICE)).toBe(5_000_000n);
  });

  it("prices ETH at the payment's own block, not at a later, better price", async () => {
    await insertPriceSample(db, 4663, 45n, 2_000_000_000n); // $2,000 when paid
    source.price = 4_000_000_000n; // $4,000 by the time the watcher looks
    source.logs = [ethLog(BOB, 10n ** 18n, 50n, 3)];
    await tick(opts());
    expect(await balanceOf(BOB)).toBe(2_000_000_000n);
  });

  it("uses the lower of the surrounding prices when the earlier sample is old", async () => {
    await insertPriceSample(db, 4663, 0n, 2_500_000_000n);
    source.price = new Error("no sample during the first tick");
    source.logs = [ethLog(BOB, 10n ** 18n, 9_000n, 3)];
    source.target = 9_100n;
    await tick({ ...opts(), maxPriceGapBlocks: 100n });
    expect(await balanceOf(BOB)).toBe(0n); // only an old sample before it, nothing after: wait
    source.price = 3_500_000_000n;
    source.head = 9_500n;
    await tick({ ...opts(), maxPriceGapBlocks: 100n });
    expect(await balanceOf(BOB)).toBe(2_500_000_000n);
  });

  it("keeps the cursor moving and USDG flowing when no price is available", async () => {
    source.price = new Error("Spot tick deviates from TWAP");
    source.logs = [ethLog(BOB, 10n ** 18n, 40n, 5), usdgLog(ALICE, 7_000_000n, 41n, 6)];
    await tick(opts());
    expect(await balanceOf(ALICE)).toBe(7_000_000n);
    expect(await balanceOf(BOB)).toBe(0n);
    expect(await readCursor(db, paymentCursorName(4663, RECEIVER))).toBe(100n);
    const { rows } = await db.query<{ status: string }>(
      "SELECT status FROM deposits WHERE asset = 'ETH'",
      [],
    );
    expect(rows[0]!.status).toBe("unpriced");

    // Samples from both sides of the payment show up later: the deposit is credited, once.
    await insertPriceSample(db, 4663, 39n, PRICE);
    await tick(opts());
    expect(await balanceOf(BOB)).toBe(0n);
    await insertPriceSample(db, 4663, 60n, PRICE + 1n);
    await tick(opts());
    await tick(opts());
    expect(await balanceOf(BOB)).toBe(3_000_000_000n);
  });

  it("rejects logs from an unexpected contract and credits nothing", async () => {
    source.logs = [{ ...usdgLog(ALICE, 1_000_000n, 20n, 1), emitter: BOB }];
    await expect(tick(opts())).rejects.toBeInstanceOf(InvalidLogError);
    expect(await balanceOf(ALICE)).toBe(0n);
  });

  it("rejects logs outside the requested range", async () => {
    const bad = usdgLog(ALICE, 1_000_000n, 500n, 1);
    source.getPaymentLogs = async () => [bad];
    await expect(tick(opts())).rejects.toBeInstanceOf(InvalidLogError);
  });

  it("skips removed logs, dust, the zero address and the receiver itself", async () => {
    await insertPriceSample(db, 4663, 20n, PRICE);
    source.logs = [
      { ...usdgLog(ALICE, 1_000_000n, 20n, 1), removed: true },
      usdgLog(ALICE, 9_999n, 21n, 2),
      ethLog(ALICE, 10n ** 12n, 21n, 7),
      ethLog("0x0000000000000000000000000000000000000000", 10n ** 18n, 22n, 3),
      usdgLog(RECEIVER, 1_000_000n, 23n, 4),
    ];
    const r = await tick(opts());
    expect(r.deposits).toBe(0);
    expect(await balanceOf(ALICE)).toBe(0n);
  });

  it("halves the chunk when the provider refuses a large range", async () => {
    source.maxRange = 30n;
    source.logs = [usdgLog(ALICE, 2_000_000n, 95n, 1)];
    await tick({ ...opts(), maxChunk: 100n });
    expect(await balanceOf(ALICE)).toBe(2_000_000n);
    expect(source.calls.every(([f, t]) => t >= f)).toBe(true);
  });

  it("goes back to big ranges after a crowded one, and leaves the rest of a backlog for later", async () => {
    source.target = 5_000n;
    const read = source.getPaymentLogs.bind(source);
    source.getPaymentLogs = async (from, to) => {
      source.maxRange = from < 50n ? 10n : null;
      return read(from, to);
    };
    const r = await tick({ ...opts(), maxChunk: 100n, maxReads: 30 });
    const sizes = source.calls.map(([f, t]) => t - f + 1n);
    expect(sizes.at(-1)).toBe(100n);
    expect(r.toBlock).toBeLessThan(5_000n);
    expect(await readCursor(db, paymentCursorName(4663, RECEIVER))).toBe(r.toBlock);
    for (let i = 0; i < 5; i++) await tick({ ...opts(), maxChunk: 100n, maxReads: 30 });
    expect(await readCursor(db, paymentCursorName(4663, RECEIVER))).toBe(5_000n);
  });

  it("falls back to block receipts when one block has too many logs", async () => {
    source.maxRange = 0n; // even a single block is refused
    source.target = 12n;
    source.logs = [usdgLog(ALICE, 3_000_000n, 11n, 1)];
    await tick({ ...opts(), maxChunk: 4n });
    expect(source.receiptCalls).toEqual([10n, 11n, 12n]);
    expect(await balanceOf(ALICE)).toBe(3_000_000n);
  });

  it("never starts before the configured start block and never rewinds", async () => {
    await tick(opts());
    source.target = 50n; // a lagging provider reports an older head
    const r = await tick(opts());
    expect(r.toBlock).toBeNull();
    expect(await readCursor(db, paymentCursorName(4663, RECEIVER))).toBe(100n);
    expect(source.calls[0]![0]).toBe(10n);
  });
});

describe("isRangeError", () => {
  it("shrinks on range errors but not on rate limiting", () => {
    expect(isRangeError(new Error("query exceeds max block range 10000"))).toBe(true);
    expect(isRangeError(new Error("query returned more than 10000 results"))).toBe(true);
    expect(isRangeError(new Error("Too Many Requests"))).toBe(false);
    expect(isRangeError(new Error("HTTP 429: rate limit exceeded"))).toBe(false);
    expect(isRangeError(new Error("execution reverted"))).toBe(false);
  });
});
