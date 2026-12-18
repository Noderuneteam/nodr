import type { Queryable } from "./db.js";

export interface OwnerCounts {
  /** Set aside for machines that run now. What they don't use goes back to the renters. */
  heldMicro: bigint;
  withdrawalsToReview: number;
  reportsToReview: number;
  openRentals: number;
  accounts: number;
  /** ETH that was paid in while there was no price. It becomes credit once there is one. */
  unpricedWei: bigint;
}

/** Where the payments watcher keeps how far it has read. */
export const paymentCursorName = (chainId: number, receiver: string) =>
  `payments:${chainId}:${receiver.toLowerCase()}`;

/** What the owner's page counts, next to getLiabilities. */
export async function getOwnerCounts(q: Queryable): Promise<OwnerCounts> {
  const { rows } = await q.query<{ held: string; w: string; r: string; jobs: string; a: string; u: string }>(
    `SELECT (SELECT COALESCE(-SUM(amount_micro), 0) FROM ledger_entries WHERE kind IN ('reserve', 'release'))::text AS held,
            (SELECT count(*) FROM withdrawals WHERE status = 'review')::text AS w,
            (SELECT count(*) FROM threat_reports WHERE status = 'needs_review')::text AS r,
            (SELECT count(*) FROM compute_jobs WHERE status IN ('queued', 'launching', 'running', 'stopping'))::text AS jobs,
            (SELECT count(*) FROM accounts)::text AS a,
            (SELECT COALESCE(SUM(amount_raw), 0) FROM deposits WHERE status = 'unpriced' AND asset = 'ETH')::text AS u`,
    [],
  );
  const x = rows[0]!;
  return {
    heldMicro: BigInt(x.held),
    withdrawalsToReview: Number(x.w),
    reportsToReview: Number(x.r),
    openRentals: Number(x.jobs),
    accounts: Number(x.a),
    unpricedWei: BigInt(x.u),
  };
}
