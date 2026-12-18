import { formatUnits } from "viem";
import { z } from "zod";
import type { PerksConfig } from "@noderune/core";
import {
  averageHolding,
  dailyUsed,
  listAccountRewards,
  listBurns,
  listUnpaidRewards,
  markRewardsPaid,
  recordBurn,
  type Db,
  type Queryable,
} from "@noderune/db";
import { readJson, type App, type RouteKit } from "./http.js";

export interface Perks {
  holder: boolean;
  averageRaw: bigint;
  discountGpuBps: number;
  discountServicesBps: number;
  aiPerDay: number;
}

/** One sample counts for at most this many times the minimum: holding more helps, but only over at least half the window. */
const SAMPLE_CAP = 2n;

/** What an account gets right now. Without a token everyone has the same, and nothing is looked up. */
export async function perksFor(q: Queryable, cfg: PerksConfig, accountId: string): Promise<Perks> {
  const t = cfg.token;
  const averageRaw = t ? await averageHolding(q, t.address, accountId, t.holderMinRaw * SAMPLE_CAP) : 0n;
  const holder = t !== null && averageRaw >= t.holderMinRaw;
  return {
    holder,
    averageRaw,
    discountGpuBps: holder ? t.discountGpuBps : 0,
    discountServicesBps: holder ? t.discountServicesBps : 0,
    aiPerDay: holder ? cfg.aiPerDayHolder : cfg.aiPerDay,
  };
}

const txHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const paidBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(200), txHash });
const burnBody = z.object({
  txHash,
  weekStart: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(
      (v) =>
        !Number.isNaN(Date.parse(v)) &&
        new Date(v).toISOString().startsWith(v) &&
        new Date(v).getUTCDay() === 1,
      "must be a Monday",
    ),
  amountRaw: z
    .string()
    .regex(/^[1-9]\d{0,77}$/)
    .transform((v) => BigInt(v)),
});

export function registerTokenRoutes(app: App, kit: RouteKit, db: Db, cfg: PerksConfig): void {
  const t = cfg.token;
  const amount = (raw: bigint) => formatUnits(raw, t?.decimals ?? 18);

  /** Public facts: the one real contract address, what holding it does, and every burn. */
  app.get("/api/v1/token", kit.limitIp("token", 120), async (c) => {
    if (!t) return c.json({ live: false });
    const burns = await listBurns(db, t.address, 52);
    return c.json({
      live: true,
      address: t.address,
      holderMin: amount(t.holderMinRaw),
      discountGpuPercent: t.discountGpuBps / 100,
      discountServicesPercent: t.discountServicesBps / 100,
      aiPerDay: cfg.aiPerDay,
      aiPerDayHolder: cfg.aiPerDayHolder,
      reportReward: amount(t.reportRewardRaw),
      burns: burns.map((b) => ({ txHash: b.txHash, weekStart: b.weekStart, amount: amount(b.amountRaw) })),
    });
  });

  app.get("/api/v1/perks", kit.limitIp("perks", 120), kit.requireSession, async (c) => {
    const { accountId } = c.get("session");
    const [p, used, rewards] = await Promise.all([
      perksFor(db, cfg, accountId),
      dailyUsed(db, accountId, "ai"),
      t ? listAccountRewards(db, accountId, 50) : [],
    ]);
    return c.json({
      ai: { usedToday: used, perDay: p.aiPerDay },
      token: t
        ? {
            holder: p.holder,
            average7d: amount(p.averageRaw),
            holderMin: amount(t.holderMinRaw),
            discountGpuPercent: p.discountGpuBps / 100,
            discountServicesPercent: p.discountServicesBps / 100,
            rewards: rewards.map((r) => ({
              kind: r.kind,
              target: r.target,
              amount: amount(r.amountRaw),
              txHash: r.txHash,
              createdAt: r.createdAt.toISOString(),
            })),
          }
        : null,
    });
  });

  app.get("/api/v1/admin/rewards", ...kit.adminOnly, async (c) => {
    const rows = await listUnpaidRewards(db, 200);
    return c.json({
      rewards: rows.map((r) => ({
        id: r.id,
        to: r.address,
        kind: r.kind,
        target: r.target,
        amount: amount(r.amountRaw),
        amountRaw: r.amountRaw.toString(),
      })),
    });
  });

  app.post("/api/v1/admin/rewards/paid", ...kit.adminOnly, async (c) => {
    const b = paidBody.parse(await readJson(c));
    return c.json({ paid: await markRewardsPaid(db, b.ids, b.txHash) });
  });

  app.post("/api/v1/admin/burns", ...kit.adminOnly, async (c) => {
    const b = burnBody.parse(await readJson(c));
    return (await recordBurn(db, t!.address, b))
      ? c.json({ ok: true }, 201)
      : c.json({ error: "already_recorded" }, 409);
  });
}
