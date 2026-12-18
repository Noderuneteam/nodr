import { isAddressEqual, type Address, type Hex } from "viem";
import type { UsdgAuthorization } from "@noderune/chain";
import { safeErrorText } from "@noderune/core";
import {
  listPendingSettlements,
  listStaleSubmitted,
  touchSettlement,
  transitionSettlement,
  type Db,
  type SettlementRow,
  type SettlementStatus,
} from "@noderune/db";

/** Chain access the settler needs. Production wraps viem; tests use a fake. */
export interface SettlerChain {
  isUsed(payer: Address, nonce: Hex): Promise<boolean>;
  /** Revert reason, or null if the transfer would succeed. Transport errors throw. */
  simulate(a: UsdgAuthorization): Promise<string | null>;
  /**
   * Build and sign the transaction without sending it. The hash is known before
   * anything leaves the process, so it can be stored first: a crash or a lost RPC
   * response can then never hide a transaction that is already on its way.
   */
  prepare(a: UsdgAuthorization): Promise<{ hash: Hex; raw: Hex }>;
  broadcast(raw: Hex): Promise<void>;
  /** Waits up to `waitMs`. null means no receipt yet (still pending or dropped). */
  receipt(hash: Hex, waitMs: number): Promise<"success" | "reverted" | null>;
  /** False while gas is too expensive to settle small top-ups. Optional. */
  gasPriceAcceptable?(): Promise<boolean>;
  /** Unix seconds. */
  now(): bigint;
}

export interface SettlerOptions {
  db: Db;
  chain: SettlerChain;
  chainId: number;
  usdg: Address;
  receiver: Address;
  batchSize?: number;
  maxAttempts?: number;
  /** Do not submit with less time than this left before validBefore. */
  submitMarginSeconds?: bigint;
  /** A `submitted` row untouched for this long is reconciled. */
  staleSeconds?: number;
  /** How long to wait for a receipt right after sending. Short: reconciliation does the rest. */
  receiptWaitMs?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
  errorText?: (err: unknown) => string;
}

export interface SettlerTickResult {
  confirmed: number;
  consumed: number;
  failed: number;
  expired: number;
  retried: number;
}

export function toAuthorization(row: SettlementRow): UsdgAuthorization {
  return {
    from: row.payer as Address,
    to: row.recipient as Address,
    value: row.valueRaw,
    validAfter: row.validAfter,
    validBefore: row.validBefore,
    nonce: row.nonce as Hex,
    signature: row.signature as Hex,
  };
}

/**
 * Submit queued USDG authorizations and reconcile ones already sent.
 *
 * The settler never credits anyone: the payments watcher credits from the
 * Transfer log. Whichever transaction lands, ours or someone else's, the payer is
 * credited exactly once, and the settler only tracks status. Every status change
 * is a compare-and-set, so two settlers cannot both act on one row.
 */
export async function settlerTick(o: SettlerOptions): Promise<SettlerTickResult> {
  const maxAttempts = o.maxAttempts ?? 3;
  const margin = o.submitMarginSeconds ?? 15n;
  const staleSeconds = o.staleSeconds ?? 30;
  const waitMs = o.receiptWaitMs ?? 3_000;
  const batch = o.batchSize ?? 20;
  const errorText = o.errorText ?? safeErrorText;
  const result: SettlerTickResult = { confirmed: 0, consumed: 0, failed: 0, expired: 0, retried: 0 };

  const move = async (
    row: SettlementRow,
    from: SettlementStatus,
    to: SettlementStatus,
    patch: Parameters<typeof transitionSettlement>[4] = {},
  ) => {
    const moved = await transitionSettlement(o.db, row.id, from, to, patch);
    if (moved && from !== to) {
      if (to === "confirmed") result.confirmed += 1;
      if (to === "consumed") result.consumed += 1;
      if (to === "failed") result.failed += 1;
      if (to === "expired") result.expired += 1;
      if (to === "pending") result.retried += 1;
      o.log?.("settlement.status", { id: row.id, status: to });
    }
    return moved;
  };

  /**
   * The authorization is spent on-chain but not by a transaction we know
   * succeeded: someone else submitted or cancelled it. "consumed", never
   * "confirmed": only the watcher's Transfer log says whether money arrived.
   */
  const consumedIfUsedElse = async (
    row: SettlementRow,
    from: SettlementStatus,
    otherwise: SettlementStatus,
    error?: string,
  ) => {
    const a = toAuthorization(row);
    if (await o.chain.isUsed(a.from, a.nonce)) return move(row, from, "consumed", { error: null });
    return move(row, from, otherwise, error === undefined ? {} : { error });
  };

  const applyReceipt = async (row: SettlementRow, outcome: "success" | "reverted" | null) => {
    if (outcome === "success") await move(row, "submitted", "confirmed", { error: null });
    // A revert is expected if someone else used the authorization first.
    else if (outcome === "reverted")
      await consumedIfUsedElse(row, "submitted", "failed", "transaction reverted");
    // null: leave it as submitted; reconciliation picks it up when it goes stale.
  };

  const handlePending = async (row: SettlementRow, progress: { hashStored: boolean }) => {
    const a = toAuthorization(row);
    if (row.validBefore <= o.chain.now() + margin) {
      await consumedIfUsedElse(row, "pending", "expired");
      return;
    }
    // Rows queued under an older configuration must not be sent anywhere else.
    if (!isAddressEqual(a.to, o.receiver) || !isAddressEqual(row.token as Address, o.usdg)) {
      await move(row, "pending", "failed", { error: "recipient or token no longer configured" });
      return;
    }
    if (row.attempts >= maxAttempts) {
      await move(row, "pending", "failed", { error: "too many attempts" });
      return;
    }

    // Claim the row. If another settler got there first, skip it.
    if (!(await transitionSettlement(o.db, row.id, "pending", "submitted", { txHash: null }))) return;
    const claimed: SettlementRow = { ...row, status: "submitted", txHash: null };

    if (await o.chain.isUsed(a.from, a.nonce)) {
      await move(claimed, "submitted", "consumed", { error: null });
      return;
    }
    const reason = await o.chain.simulate(a);
    if (reason !== null) {
      await move(claimed, "submitted", "failed", { error: `simulation reverted: ${reason}` });
      return;
    }
    const tx = await o.chain.prepare(a);
    // An attempt is a transaction that may have left. If the row moved on meanwhile, this one stays here.
    const stored = await transitionSettlement(o.db, row.id, "submitted", "submitted", {
      txHash: tx.hash,
      incrementAttempts: true,
    });
    if (!stored) return;
    progress.hashStored = true;
    await o.chain.broadcast(tx.raw);
    o.log?.("settlement.sent", { id: row.id, tx: tx.hash });
    await applyReceipt({ ...claimed, txHash: tx.hash }, await o.chain.receipt(tx.hash, waitMs));
  };

  const reconcileSubmitted = async (row: SettlementRow) => {
    if (row.txHash) {
      const outcome = await o.chain.receipt(row.txHash as Hex, 0);
      if (outcome !== null) {
        await applyReceipt(row, outcome);
        return;
      }
    }
    // No receipt (dropped, never broadcast, or the process stopped before sending).
    const expired = row.validBefore <= o.chain.now() + margin;
    const next: SettlementStatus = expired ? "expired" : row.attempts >= maxAttempts ? "failed" : "pending";
    await consumedIfUsedElse(row, "submitted", next, next === "pending" ? undefined : "no receipt");
  };

  // 1. Reconcile stale submitted rows. Errors leave the row as it is: only on-chain
  //    facts may change a row that might have a transaction in flight.
  for (const row of await listStaleSubmitted(o.db, o.chainId, staleSeconds, batch)) {
    try {
      await reconcileSubmitted(row);
    } catch (err) {
      o.log?.("settlement.reconcile_error", { id: row.id, error: errorText(err) });
      await touchSettlement(o.db, row.id);
    }
  }

  // 2. Submit pending rows, unless gas is too expensive right now.
  if (o.chain.gasPriceAcceptable && !(await o.chain.gasPriceAcceptable())) {
    o.log?.("settler.gas_too_high");
    return result;
  }
  for (const row of await listPendingSettlements(o.db, o.chainId, batch)) {
    const progress = { hashStored: false };
    try {
      await handlePending(row, progress);
    } catch (err) {
      const message = errorText(err);
      o.log?.("settlement.error", { id: row.id, error: message });
      // Once a hash is stored, a transaction may be on its way: leave the row for reconciliation. The next
      // one would get the same number and could replace it, so it waits for the next pass.
      if (progress.hashStored) break;
      // Nothing was sent. An RPC problem is no reason to give up: the signature itself expires.
      await move(row, "submitted", "pending", { error: message });
    }
  }
  return result;
}
