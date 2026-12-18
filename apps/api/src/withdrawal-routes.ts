import { getAddress } from "viem";
import { z } from "zod";
import { formatUsd, usd } from "@noderune/core";
import {
  approveWithdrawal,
  getBalance,
  getLiabilities,
  getWithdrawable,
  InsufficientCreditError,
  listOpenWithdrawals,
  listWithdrawals,
  requestWithdrawal,
  returnWithdrawal,
  WithdrawalLimitError,
  type Db,
  type Withdrawal,
} from "@noderune/db";
import { readJson, isUuid, type App, type RouteKit } from "./http.js";

export interface WithdrawalConfig {
  open: boolean;
  chainId: number;
  minMicro: bigint;
  autoMicro: bigint;
}

const MAX_PER_DAY = 5;
const requestBody = z.object({
  amountUsd: z.union([z.literal("all"), z.string().regex(/^\d{1,9}(\.\d{1,6})?$/)]),
});
const decisionBody = z.object({
  decision: z.enum(["approve", "return"]),
  reason: z.string().trim().min(3).max(200),
  /** The admin looked at the chain: no transfer went through. */ checked: z.boolean().default(false),
});

/** Dollars rounded down to the cent: never show more than there is. */
const usdDown = (micro: bigint) => formatUsd((micro / 10_000n) * 10_000n);

const view = (w: Withdrawal) => ({
  id: w.id,
  status: w.status,
  amountUsd: formatUsd(w.amountMicro),
  amountMicro: w.amountMicro.toString(),
  to: getAddress(w.recipient),
  txHash: w.txHash,
  note: w.note,
  cancellable: w.status === "review" && w.payer === null,
  createdAt: w.createdAt.toISOString(),
  closedAt: w.closedAt?.toISOString() ?? null,
});

/**
 * Take unspent credit back. The API only moves credit and writes the request; the payout worker
 * holds the key and sends. The destination is the account's own wallet and cannot be chosen, so
 * a stolen session can do no more than send the money home.
 */
export function registerWithdrawalRoutes(app: App, kit: RouteKit, db: Db, cfg: WithdrawalConfig): void {
  app.get("/api/v1/withdrawals", kit.limitIp("withdrawals-read", 120), kit.requireSession, async (c) => {
    const { accountId } = c.get("session");
    const [rows, balance, available] = await Promise.all([
      listWithdrawals(db, accountId, 20),
      getBalance(db, accountId),
      getWithdrawable(db, accountId),
    ]);
    return c.json({
      open: cfg.open,
      balanceUsd: usdDown(balance),
      withdrawableUsd: usdDown(available),
      withdrawableMicro: available.toString(),
      minUsd: formatUsd(cfg.minMicro),
      withdrawals: rows.map(view),
    });
  });

  app.post(
    "/api/v1/withdrawals",
    kit.limitIp("withdraw-ip", 20),
    kit.requireSession,
    kit.limitAccount("withdraw", 5),
    async (c) => {
      if (!cfg.open) return c.json({ error: "payments_closed" }, 503);
      const { amountUsd } = requestBody.parse(await readJson(c));
      try {
        const w = await requestWithdrawal(
          db,
          {
            accountId: c.get("session").accountId,
            chainId: cfg.chainId,
            amountMicro: amountUsd === "all" ? "all" : usd(amountUsd),
          },
          { minMicro: cfg.minMicro, autoMicro: cfg.autoMicro, maxPerDay: MAX_PER_DAY },
        );
        return c.json(view(w), 201);
      } catch (err) {
        if (err instanceof InsufficientCreditError)
          return c.json({ error: "insufficient_credit", withdrawableUsd: usdDown(err.available) }, 402);
        if (err instanceof WithdrawalLimitError) {
          const status = err.reason === "below_minimum" ? 422 : err.reason === "open_withdrawal" ? 409 : 429;
          return c.json({ error: err.reason, minUsd: formatUsd(cfg.minMicro) }, status);
        }
        throw err;
      }
    },
  );

  /** Only while it waits for a person. Once queued it may be on its way. */
  app.post(
    "/api/v1/withdrawals/:id/cancel",
    kit.limitIp("withdraw-ip", 20),
    kit.requireSession,
    async (c) => {
      const id = c.req.param("id");
      const w = isUuid(id)
        ? await returnWithdrawal(db, id, ["review"], {
            note: "Cancelled by you",
            accountId: c.get("session").accountId,
          })
        : null;
      return w ? c.json(view(w)) : c.json({ error: "not_cancellable" }, 409);
    },
  );

  // ---- Admins ----

  app.get("/api/v1/admin/withdrawals", ...kit.adminOnly, async (c) => {
    const [rows, owed] = await Promise.all([listOpenWithdrawals(db, 100), getLiabilities(db)]);
    return c.json({
      balancesUsd: formatUsd(owed.balancesMicro),
      openWithdrawalsUsd: formatUsd(owed.openWithdrawalsMicro),
      withdrawals: rows.map((w) => ({
        ...view(w),
        attempts: w.attempts,
        approvedBy: w.approvedBy,
        wasSigned: w.payer !== null,
      })),
    });
  });

  app.post("/api/v1/admin/withdrawals/:id/decision", ...kit.adminOnly, async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return c.json({ error: "not_found" }, 404);
    const b = decisionBody.parse(await readJson(c));
    const done =
      b.decision === "approve"
        ? await approveWithdrawal(db, id, c.get("session").address)
        : (await returnWithdrawal(db, id, ["review"], { note: b.reason, unsignedOnly: !b.checked })) !== null;
    if (!done && b.decision === "return" && !b.checked) {
      const { rows } = await db.query("SELECT 1 FROM withdrawals WHERE id = $1 AND status = 'review'", [id]);
      if (rows.length > 0) return c.json({ error: "was_sent" }, 409);
    }
    return done ? c.json({ id, decision: b.decision }) : c.json({ error: "already_decided" }, 409);
  });
}
