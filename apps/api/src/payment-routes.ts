import { getAddress, isAddressEqual, type Address } from "viem";
import { z } from "zod";
import {
  AuthorizationError,
  checkAuthorizationOffchain,
  type SeenPayment,
  type UsdgAuthorization,
} from "@noderune/chain";
import { formatUsd } from "@noderune/core";
import {
  countOpenSettlements,
  enqueueSettlement,
  findSettlement,
  getSettlement,
  latestPrice,
  listDeposits,
  listLedger,
  TooManyOpenSettlementsError,
  type Db,
} from "@noderune/db";
import type { ApiConfig } from "./config.js";
import { addressField, hexField, isUuid, readJson, type App, type RouteKit } from "./http.js";

const MAX_OPEN_TOPUPS = 3;
/** An authorization must stay valid long enough to be sent, and not so long that it is forgotten. */
const MIN_REMAINING_SECONDS = 120n;
const MAX_REMAINING_SECONDS = 86_400n;

const uint = z
  .string()
  .regex(/^\d{1,78}$/)
  .transform((v) => BigInt(v));

const topupBody = z.object({
  from: addressField,
  to: addressField,
  value: uint,
  validAfter: uint,
  validBefore: uint,
  nonce: hexField(32),
  signature: hexField(65),
});

export interface PaymentDeps {
  config: ApiConfig;
  chainId: number;
  simulateAuthorization(a: UsdgAuthorization): Promise<string | null>;
  findUnconfirmedPayments?(
    payer: Address,
  ): Promise<{ payments: SeenPayment[]; safeBlock: bigint; headBlock: bigint }>;
  now(): Date;
}

/** Money coming in: where to pay, what arrived, and USDG top-ups by signed permission (EIP-3009). */
export function registerPaymentRoutes(app: App, kit: RouteKit, db: Db, deps: PaymentDeps): void {
  const { config, chainId } = deps;
  const open = config.PAYMENTS === "on";
  const reads = [kit.limitIp("read-ip", 300), kit.requireSession, kit.limitAccount("read", 120)] as const;

  app.get("/api/v1/payment-info", kit.limitIp("payment-info", 300), async (c) => {
    const ethPrice = await latestPrice(db, chainId, 900);
    return c.json({
      chainId,
      open,
      // No address to pay to while payments are closed.
      receiver: open ? config.PAYMENT_RECEIVER_ADDRESS : null,
      usdg: config.USDG_ADDRESS,
      minTopupUsd: formatUsd(config.minTopupMicro),
      maxTopupUsd: formatUsd(config.maxTopupMicro),
      minWithdrawalUsd: formatUsd(config.withdrawMinMicro),
      autoWithdrawalUsd: formatUsd(config.withdrawAutoMicro),
      // Only to show what an amount of ETH is worth now. Deposits are priced by the watcher.
      ethUsd: ethPrice === null ? null : formatUsd(ethPrice),
    });
  });

  app.get("/api/v1/ledger", ...reads, async (c) => {
    const asked = Number(c.req.query("limit") ?? "50");
    const size = Number.isInteger(asked) && asked >= 1 && asked <= 200 ? asked : 50;
    const entries = await listLedger(db, c.get("session").accountId, size);
    return c.json({
      entries: entries.map((e) => ({
        ...e,
        amountMicro: e.amountMicro.toString(),
        amountUsd: formatUsd(e.amountMicro),
      })),
    });
  });

  /** Credited deposits, plus payments on-chain whose block is not final yet. Only the first count. */
  app.get("/api/v1/deposits", ...reads, kit.limitAccount("deposits", 20), async (c) => {
    const { accountId, address } = c.get("session");
    const credited = await listDeposits(db, accountId, 50);
    const known = new Set(credited.map((d) => `${d.txHash}:${d.logIndex}`));
    // The list of credited deposits is still useful when the chain cannot be read.
    const seen = await deps.findUnconfirmedPayments?.(getAddress(address)).catch(() => null);
    const confirming = seen?.payments.filter((p) => !known.has(`${p.txHash.toLowerCase()}:${p.logIndex}`));
    return c.json({
      deposits: credited.map((d) => ({
        ...d,
        blockNumber: d.blockNumber.toString(),
        amountRaw: d.amountRaw.toString(),
        usdMicro: d.usdMicro.toString(),
        usd: d.status === "credited" ? formatUsd(d.usdMicro) : null,
      })),
      confirming: (confirming ?? []).map((p) => ({
        ...p,
        blockNumber: p.blockNumber.toString(),
        amountRaw: p.amountRaw.toString(),
      })),
      chain: seen ? { safeBlock: seen.safeBlock.toString(), headBlock: seen.headBlock.toString() } : null,
    });
  });

  app.post(
    "/api/v1/topup/usdg",
    kit.limitIp("topup-ip", 20),
    kit.requireSession,
    kit.limitAccount("topup", 10),
    async (c) => {
      if (!open) return c.json({ error: "payments_closed" }, 503);
      const a = topupBody.parse(await readJson(c));
      if (!isAddressEqual(a.from, getAddress(c.get("session").address)))
        return c.json({ error: "payer_mismatch" }, 403);

      // Cheap checks before the RPC call. A retry of an accepted request is answered
      // from the database, even if the authorization has been used on-chain since.
      const known = await findSettlement(db, chainId, a.from, a.nonce);
      if (known) return c.json({ id: known.id, status: known.status }, 200);
      if ((await countOpenSettlements(db, a.from)) >= MAX_OPEN_TOPUPS)
        return c.json({ error: "too_many_pending" }, 429);

      try {
        await checkAuthorizationOffchain(a, {
          chainId,
          usdg: config.USDG_ADDRESS,
          receiver: config.PAYMENT_RECEIVER_ADDRESS,
          // USDG has 6 decimals, so raw units are micro-dollars.
          minValue: config.minTopupMicro,
          maxValue: config.maxTopupMicro,
          now: BigInt(Math.floor(deps.now().getTime() / 1000)),
          minRemainingSeconds: MIN_REMAINING_SECONDS,
          maxRemainingSeconds: MAX_REMAINING_SECONDS,
        });
      } catch (err) {
        if (err instanceof AuthorizationError)
          return c.json({ error: "invalid_authorization", code: err.code }, 422);
        throw err;
      }

      let reason: string | null;
      try {
        reason = await deps.simulateAuthorization(a);
      } catch {
        return c.json({ error: "chain_unavailable" }, 503);
      }
      if (reason !== null)
        return c.json(
          { error: "invalid_authorization", code: "WOULD_REVERT", reason: reason.slice(0, 200) },
          422,
        );

      const { from, to, value, ...rest } = a;
      try {
        const { row, created } = await enqueueSettlement(
          db,
          { ...rest, chainId, token: config.USDG_ADDRESS, payer: from, recipient: to, valueRaw: value },
          MAX_OPEN_TOPUPS,
        );
        return c.json({ id: row.id, status: row.status }, created ? 201 : 200);
      } catch (err) {
        if (err instanceof TooManyOpenSettlementsError) return c.json({ error: "too_many_pending" }, 429);
        throw err;
      }
    },
  );

  app.get("/api/v1/topup/:id", ...reads, async (c) => {
    const id = c.req.param("id");
    const row = isUuid(id) ? await getSettlement(db, id) : null;
    // Same answer for "missing" and "someone else's": ids are not an oracle.
    if (!row || row.payer !== c.get("session").address) return c.json({ error: "not_found" }, 404);
    return c.json({ id: row.id, status: row.status, txHash: row.txHash, valueUsd: formatUsd(row.valueRaw) });
  });
}
