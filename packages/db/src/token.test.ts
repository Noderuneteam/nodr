import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "./db.js";
import { createReport, decideReport } from "./immunity.js";
import { ensureAccount } from "./ledger.js";
import { createTestDb } from "./testing.js";
import {
  averageHolding,
  dailyUsed,
  grantReportRewards,
  HOLDER_MIN_RUNS,
  listAccountRewards,
  listBurns,
  listUnpaidRewards,
  markRewardsPaid,
  recordBurn,
  recordHolderSample,
  takeDaily,
} from "./token.js";

const TOKEN = "0x7777777777777777777777777777777777777777";
const SCAM = "0x6666666666666666666666666666666666666666";
const TX = `0x${"ab".repeat(32)}`;

describe("token groundwork", () => {
  let db: Db;
  let a: string;
  let b: string;
  beforeEach(async () => {
    db = await createTestDb();
    a = await ensureAccount(db, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    b = await ensureAccount(db, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  });
  afterEach(() => db.close());

  const HUGE = 10n ** 40n;

  it("lets no single run make up for the others", async () => {
    await recordHolderSample(db, TOKEN, [{ accountId: a, balanceRaw: HUGE }]);
    for (let i = 1; i < HOLDER_MIN_RUNS; i++)
      await recordHolderSample(db, TOKEN, [{ accountId: b, balanceRaw: 100n }]);
    expect(await averageHolding(db, TOKEN, a, 200n)).toBe(8n); // 200 / 24
    expect(await averageHolding(db, TOKEN, b, 200n)).toBe(95n); // 23 * 100 / 24
  });

  it("averages over every run, so a balance held for a moment is worth little", async () => {
    await recordHolderSample(db, TOKEN, [{ accountId: a, balanceRaw: 2_400n }]);
    expect(await averageHolding(db, TOKEN, a, HUGE)).toBe(100n); // one run counts as one of 24
    for (let i = 1; i < HOLDER_MIN_RUNS * 2; i++) {
      await recordHolderSample(db, TOKEN, [
        { accountId: a, balanceRaw: 0n },
        { accountId: b, balanceRaw: 10n ** 30n },
      ]);
    }
    expect(await averageHolding(db, TOKEN, a, HUGE)).toBe(50n);
    expect(await averageHolding(db, TOKEN, b, HUGE)).toBe((10n ** 30n * 47n) / 48n);
    expect(await averageHolding(db, "0x1111111111111111111111111111111111111111", b, HUGE)).toBe(0n);
  });

  it("forgets runs older than the window", async () => {
    await recordHolderSample(db, TOKEN, [{ accountId: a, balanceRaw: 2_400n }]);
    await db.query("UPDATE holder_sample_runs SET taken_at = now() - interval '7 days 1 hour'");
    expect(await averageHolding(db, TOKEN, a, HUGE)).toBe(0n);
    await db.query("UPDATE holder_sample_runs SET taken_at = now() - interval '9 days'");
    await recordHolderSample(db, TOKEN, []);
    expect((await db.query("SELECT 1 FROM holder_samples")).rows).toHaveLength(0);
  });

  it("counts daily use per account and never past the limit", async () => {
    const taken = await Promise.all(Array.from({ length: 9 }, () => takeDaily(db, a, "ai", 5)));
    expect(taken.filter(Boolean)).toHaveLength(5);
    expect(await dailyUsed(db, a, "ai")).toBe(5);
    expect(await takeDaily(db, b, "ai", 5)).toBe(true);
    expect(await takeDaily(db, b, "ai", 0)).toBe(false);
  });

  it("rewards only the report that first put a scam on the list, once", async () => {
    const report = async (accountId: string, kind: "address" | "tx", target: string) => {
      const r = await createReport(
        db,
        { accountId, chainId: 4663, kind, target, note: null },
        { maxOpen: 10, maxRecentRejected: 5, rejectedWindowDays: 7 },
      );
      await decideReport(db, r.report.id, {
        from: ["pending"],
        status: "verified",
        verdict: {},
        list: [{ kind: "address", value: SCAM, reason: "drainer" }],
      });
    };
    await report(a, "address", SCAM);
    await report(b, "address", SCAM); // same scam, second wallet
    await report(b, "tx", TX); // same scam, through one of its transactions
    expect(await grantReportRewards(db, TOKEN, 0n)).toBe(0);
    expect(await grantReportRewards(db, TOKEN, 5n)).toBe(1);
    expect(await grantReportRewards(db, TOKEN, 5n)).toBe(0);
    expect(await listAccountRewards(db, b, 10)).toHaveLength(0);

    const [r] = await listUnpaidRewards(db, 10);
    expect(r).toMatchObject({ accountId: a, amountRaw: 5n, txHash: null });
    expect(await markRewardsPaid(db, [r!.id], TX)).toBe(1);
    expect(await markRewardsPaid(db, [r!.id], `0x${"cd".repeat(32)}`)).toBe(0);
    expect((await listAccountRewards(db, a, 10))[0]!.txHash).toBe(TX);
  });

  it("records each burn once", async () => {
    const burn = { txHash: TX, weekStart: "2027-01-11", amountRaw: 7n };
    expect(await recordBurn(db, TOKEN, burn)).toBe(true);
    expect(await recordBurn(db, TOKEN, burn)).toBe(false);
    expect(await listBurns(db, TOKEN, 10)).toEqual([burn]);
  });
});
