import { randomUUID } from "node:crypto";
import { keccak256, toHex, type Address, type Hex } from "viem";
import type { UsdgAuthorization } from "@noderune/chain";
import { formatUsd, safeErrorText } from "@noderune/core";
import {
  autoPaidLastDay,
  failWithdrawalAttempt,
  holdWithdrawal,
  isBackedByLedger,
  listQueuedWithdrawals,
  listSendingWithdrawals,
  markWithdrawalPaid,
  markWithdrawalSending,
  releaseExpiredWithdrawal,
  takeLease,
  touchWithdrawal,
  type Db,
  type Withdrawal,
} from "@noderune/db";

/** Chain access the payout worker needs. Production wraps viem; tests use a fake. */
export interface PayoutChain {
  /** The wallet that holds the USDG float and signs. */
  payer: Address;
  /** USDG in that wallet, raw units (= micro-dollars). */
  float(): Promise<bigint>;
  /**
   * What the chain says about one sent transfer. Public RPCs keep no state for the final block
   * (it is minutes old), so the nonce is read at the head, together with the head time.
   */
  transferState(
    payer: Address,
    nonce: Hex,
    txHash: Hex,
  ): Promise<{
    /** Our transaction succeeded in a block that will not be reorganised. */
    landed: boolean;
    /** Time of the newest block that will not be reorganised. */
    finalTime: bigint;
    /** Head time and nonce state, read in one call so that they belong to the same block. */
    headTime: bigint;
    used: boolean;
  }>;
  sign(a: Omit<UsdgAuthorization, "signature">): Promise<UsdgAuthorization>;
  /** Revert reason, or null if the transfer would succeed. Transport errors throw. */
  simulate(a: UsdgAuthorization): Promise<string | null>;
  prepare(a: UsdgAuthorization): Promise<{ hash: Hex; raw: Hex }>;
  broadcast(raw: Hex): Promise<void>;
  gasPriceAcceptable(): Promise<boolean>;
  /** Time of the newest block, unix seconds. */
  now(): Promise<bigint>;
}

export interface PayoutOptions {
  db: Db;
  chain: PayoutChain;
  chainId: number;
  /** Most USDG sent in 24 hours without an admin, over all accounts. */
  dailyLimitMicro: bigint;
  batchSize?: number;
  maxAttempts?: number;
  staleSeconds?: number;
  retrySeconds?: number;
  validitySeconds?: bigint;
  /** Names this process. While one copy works, a second one does nothing. */
  holder?: string;
  log?: (event: string, data?: Record<string, unknown>) => void;
  errorText?: (err: unknown) => string;
}

export interface PayoutTickResult {
  sent: number;
  paid: number;
  held: number;
  released: number;
}

/**
 * One nonce per withdrawal, for ever. USDG moves money once per payer and nonce, so however often
 * a withdrawal is signed and sent again, the token itself lets it be paid only once. (A repeat
 * does not revert: it succeeds and moves nothing. See fork-check.ts.)
 *
 * "bastion" is a name from before the launch. It is part of every nonce, so it has to stay: with
 * another word, withdrawals that were already sent could be paid again.
 */
export function withdrawalNonce(chainId: number, id: string): Hex {
  return keccak256(toHex(`bastion-withdrawal:${chainId}:${id.toLowerCase()}`));
}

export const payoutLease = (chainId: number) => `payout:${chainId}`;
/** Longer than anything between two renewals can take. */
const LEASE_SECONDS = 180;
export const PAYOUT_HOLDER = randomUUID();

/**
 * Pay queued withdrawals and follow the ones already sent.
 *
 * Credit left the balance when the user asked. Here money may go out at most once, and credit
 * may only come back when no signed transfer can land any more. A row that is "sending" ends in
 * one of two ways. Our transaction is in a final block: paid. Or a final block is already past
 * valid_before: from there on USDG accepts nothing we signed, so the nonce cannot change any
 * more, and it says paid (used) or never paid (unused).
 */
export async function payoutTick(o: PayoutOptions): Promise<PayoutTickResult> {
  const batch = o.batchSize ?? 20;
  const maxAttempts = o.maxAttempts ?? 3;
  const errorText = o.errorText ?? safeErrorText;
  const payer = o.chain.payer.toLowerCase();
  const result: PayoutTickResult = { sent: 0, paid: 0, held: 0, released: 0 };

  // Two copies would share one wallet: they would use the same transaction numbers and could
  // each send up to the daily limit.
  const mine = () => takeLease(o.db, payoutLease(o.chainId), o.holder ?? PAYOUT_HOLDER, LEASE_SECONDS);
  if (!(await mine())) {
    o.log?.("payout.other_copy_running");
    return result;
  }

  // 1. Follow what was sent. Errors change nothing: the row is looked at again later.
  for (const w of await listSendingWithdrawals(o.db, o.chainId, o.staleSeconds ?? 30, batch)) {
    try {
      // Maybe signed by an earlier payout wallet: that wallet's nonces say what happened.
      const t = await o.chain.transferState(
        w.payer as Address,
        withdrawalNonce(o.chainId, w.id),
        w.txHash as Hex,
      );
      const settled = t.finalTime > w.validBefore! && t.headTime > w.validBefore!;
      if (t.landed || (settled && t.used)) {
        if (await markWithdrawalPaid(o.db, w.id)) {
          result.paid += 1;
          o.log?.("payout.paid", { id: w.id, tx: w.txHash });
        }
      } else if (settled) {
        if (await releaseExpiredWithdrawal(o.db, w.id, w.validBefore!, maxAttempts)) {
          result.released += 1;
          o.log?.("payout.expired", { id: w.id, attempts: w.attempts });
        }
      } else await touchWithdrawal(o.db, w.id);
    } catch (err) {
      o.log?.("payout.follow_error", { id: w.id, error: errorText(err) });
      await touchWithdrawal(o.db, w.id);
    }
  }

  // 2. Send what is queued.
  const queued = await listQueuedWithdrawals(o.db, o.chainId, o.retrySeconds ?? 60, batch);
  if (queued.length === 0) return result;
  if (!(await o.chain.gasPriceAcceptable())) {
    o.log?.("payout.gas_too_high");
    return result;
  }
  let float = await o.chain.float();

  const hold = async (w: Withdrawal, note: string) => {
    if (!(await holdWithdrawal(o.db, w.id, note))) return;
    result.held += 1;
    o.log?.("payout.held", { id: w.id, note });
  };

  const time = await o.chain.now();

  for (const w of queued) {
    if (!(await mine())) break;
    if (w.payer !== null && w.payer !== payer) {
      await hold(w, "Waiting for a person to check it");
      continue;
    }
    if (!(await isBackedByLedger(o.db, w.id))) {
      await hold(w, "Waiting for a person to check it");
      o.log?.("payout.not_in_ledger", { id: w.id });
      continue;
    }
    if (w.approvedBy === null && (await autoPaidLastDay(o.db)) + w.amountMicro > o.dailyLimitMicro) {
      await hold(w, "Today's automatic limit is used up, so a person checks it first");
      continue;
    }
    if (float < w.amountMicro) {
      // Not the user's problem and not a failed attempt: it goes out once the wallet is topped up.
      o.log?.("payout.float_low", {
        id: w.id,
        floatUsd: formatUsd(float),
        neededUsd: formatUsd(w.amountMicro),
      });
      await touchWithdrawal(o.db, w.id);
      continue;
    }
    let raw: Hex;
    try {
      const a = await o.chain.sign({
        from: o.chain.payer,
        to: w.recipient as Address,
        value: w.amountMicro,
        validAfter: 0n,
        validBefore: time + (o.validitySeconds ?? 600n),
        nonce: withdrawalNonce(o.chainId, w.id),
      });
      const reason = await o.chain.simulate(a);
      if (reason !== null) {
        o.log?.("payout.would_revert", { id: w.id, reason });
        await failWithdrawalAttempt(o.db, w.id, "USDG refused this transfer", maxAttempts);
        continue;
      }
      const tx = await o.chain.prepare(a);
      // The row says "sending" before anything leaves this process. If it was returned or
      // taken meanwhile, the signed transfer is dropped here and nobody else has seen it.
      if (!(await markWithdrawalSending(o.db, w.id, { payer, validBefore: a.validBefore, txHash: tx.hash })))
        continue;
      raw = tx.raw;
      float -= w.amountMicro;
      result.sent += 1;
    } catch (err) {
      // Nothing was sent. An RPC problem is not a failed attempt; look again after a moment.
      o.log?.("payout.prepare_error", { id: w.id, error: errorText(err) });
      await touchWithdrawal(o.db, w.id);
      continue;
    }
    try {
      await o.chain.broadcast(raw);
      o.log?.("payout.sent", { id: w.id });
    } catch (err) {
      // It may or may not have arrived. Step 1 finds out from the chain. The next transaction would get
      // the same number and could replace it, so the rest waits for the next pass.
      o.log?.("payout.broadcast_error", { id: w.id, error: errorText(err) });
      break;
    }
  }
  return result;
}
