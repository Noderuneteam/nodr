import { randomUUID } from "node:crypto";
import { big, type Db, type Queryable } from "./db.js";
import { InsufficientCreditError, reserveIn, settleIn } from "./ledger.js";
import type { ComputeProviderName } from "./compute.js";

export type DiskStatus = "creating" | "ready" | "deleting" | "deleted" | "failed";
export type DiskEndReason = "user" | "unpaid" | "create_failed";

export interface ComputeDisk {
  id: string;
  accountId: string;
  provider: ComputeProviderName;
  name: string;
  sizeGb: number;
  dataCenter: string;
  status: DiskStatus;
  endReason: DiskEndReason | null;
  pricePerDayMicro: bigint;
  reservationId: string;
  volumeId: string | null;
  createAttempts: number;
  paidUntil: Date | null;
  createdAt: Date;
  /** The open rental that has this disk attached. */
  jobId: string | null;
}

export class DiskError extends Error {
  constructor(readonly reason: "too_many" | "full" | "in_use" | "not_ready" | "unpaid" | "not_found") {
    super(reason);
  }
}

export const DAY_MS = 86_400_000;

const OPEN_JOB = "status IN ('queued','launching','running','stopping')";
const COLUMNS = `d.id, d.account_id, d.provider, d.name, d.size_gb, d.data_center, d.status, d.end_reason,
  d.price_per_day_micro::text AS price, d.reservation_id, d.provider_volume_id, d.create_attempts, d.paid_until,
  d.created_at, (SELECT j.id FROM compute_jobs j WHERE j.disk_id = d.id AND j.${OPEN_JOB}) AS job_id`;

interface DiskRow {
  id: string;
  account_id: string;
  provider: ComputeProviderName;
  name: string;
  size_gb: number;
  data_center: string;
  status: DiskStatus;
  end_reason: DiskEndReason | null;
  price: string;
  reservation_id: string;
  provider_volume_id: string | null;
  create_attempts: number;
  paid_until: Date | string | null;
  created_at: Date | string;
  job_id: string | null;
}

const toDisk = (r: DiskRow): ComputeDisk => ({
  id: r.id,
  accountId: r.account_id,
  provider: r.provider,
  name: r.name,
  sizeGb: Number(r.size_gb),
  dataCenter: r.data_center,
  status: r.status,
  endReason: r.end_reason,
  pricePerDayMicro: BigInt(r.price),
  reservationId: r.reservation_id,
  volumeId: r.provider_volume_id,
  createAttempts: Number(r.create_attempts),
  paidUntil: r.paid_until === null ? null : new Date(r.paid_until),
  createdAt: new Date(r.created_at),
  jobId: r.job_id,
});

async function lockDisk(q: Queryable, id: string): Promise<ComputeDisk | null> {
  const locked = await q.query("SELECT 1 FROM compute_disks WHERE id = $1 FOR UPDATE", [id]);
  if (locked.rows.length === 0) return null;
  // Read again after the lock, so the attached rental is the current one.
  return getDisk(q, id);
}

export async function getDisk(q: Queryable, id: string): Promise<ComputeDisk | null> {
  const { rows } = await q.query<DiskRow>(`SELECT ${COLUMNS} FROM compute_disks d WHERE d.id = $1`, [id]);
  return rows[0] ? toDisk(rows[0]) : null;
}

/** Disks of one account: all open ones, and those that ended in the last 30 days. */
export async function listDisks(q: Queryable, accountId: string): Promise<ComputeDisk[]> {
  const { rows } = await q.query<DiskRow>(
    `SELECT ${COLUMNS} FROM compute_disks d WHERE d.account_id = $1
       AND (d.ended_at IS NULL OR d.ended_at > now() - interval '30 days')
     ORDER BY d.created_at DESC LIMIT 20`,
    [accountId],
  );
  return rows.map(toDisk);
}

/** Space sold on one provider, in GB. */
export async function storedGb(q: Queryable, provider: string): Promise<number> {
  const { rows } = await q.query<{ gb: number }>(
    `SELECT COALESCE(SUM(size_gb), 0)::int AS gb FROM compute_disks
     WHERE provider = $1 AND status IN ('creating','ready','deleting')`,
    [provider],
  );
  return rows[0]!.gb;
}

export interface NewDisk {
  accountId: string;
  provider: ComputeProviderName;
  name: string;
  sizeGb: number;
  dataCenter: string;
  pricePerDayMicro: bigint;
  maxPerAccount: number;
  /** Space we sell in total. */
  totalGb: number;
}

/** Hold the first day and record the order. The worker makes the disk. */
export async function createDisk(db: Db, x: NewDisk): Promise<ComputeDisk> {
  return db.tx(async (q) => {
    // A number of its own: whoever holds 4663002 already has an account locked, and here that comes later.
    await q.query("SELECT pg_advisory_xact_lock(4663003)");
    const mine = await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM compute_disks WHERE account_id = $1 AND status IN ('creating','ready','deleting')`,
      [x.accountId],
    );
    if (mine.rows[0]!.n >= x.maxPerAccount) throw new DiskError("too_many");
    if ((await storedGb(q, x.provider)) + x.sizeGb > x.totalGb) throw new DiskError("full");
    const id = randomUUID();
    const reservationId = await reserveIn(q, {
      accountId: x.accountId,
      amount: x.pricePerDayMicro,
      purpose: "disk",
      key: `disk:${id}`,
    });
    await q.query(
      `INSERT INTO compute_disks (id, account_id, provider, name, size_gb, data_center, price_per_day_micro, reservation_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, x.accountId, x.provider, x.name, x.sizeGb, x.dataCenter, big(x.pricePerDayMicro), reservationId],
    );
    return (await getDisk(q, id))!;
  });
}

/**
 * The disk a new rental wants, locked until the rental is recorded: it cannot be deleted or given
 * to another rental in between.
 */
export async function claimDisk(
  q: Queryable,
  x: { diskId: string; accountId: string; provider: ComputeProviderName; now: Date },
): Promise<ComputeDisk> {
  const disk = await lockDisk(q, x.diskId);
  if (!disk || disk.accountId !== x.accountId || disk.provider !== x.provider)
    throw new DiskError("not_found");
  if (disk.status !== "ready" || !disk.paidUntil) throw new DiskError("not_ready");
  if (disk.jobId) throw new DiskError("in_use");
  if (disk.paidUntil <= x.now) throw new DiskError("unpaid");
  return disk;
}

/** Start the removal of a disk and everything on it. Refused while a rental uses it. */
export async function deleteDisk(
  db: Db,
  x: { id: string; accountId: string; reason: "user" | "unpaid" },
): Promise<ComputeDisk> {
  return db.tx(async (q) => {
    const disk = await lockDisk(q, x.id);
    if (!disk || disk.accountId !== x.accountId) throw new DiskError("not_found");
    if (disk.status === "deleting" || disk.status === "deleted") return disk;
    if (disk.status !== "ready") throw new DiskError("not_ready");
    if (disk.jobId) throw new DiskError("in_use");
    await q.query("UPDATE compute_disks SET status = 'deleting', end_reason = $2 WHERE id = $1", [
      x.id,
      x.reason,
    ]);
    return (await getDisk(q, x.id))!;
  });
}

// ---- Worker side ----

/** Disks that need something now: being made, being removed, or with a day to pay. */
export async function disksWithWork(q: Queryable, provider: string, now: Date): Promise<ComputeDisk[]> {
  const { rows } = await q.query<DiskRow>(
    `SELECT ${COLUMNS} FROM compute_disks d WHERE d.provider = $1
       AND (d.status IN ('creating','deleting') OR (d.status = 'ready' AND d.paid_until <= $2))
     ORDER BY d.created_at`,
    [provider, now],
  );
  return rows.map(toDisk);
}

/** Did a rental with this disk run at that time or later? */
export async function diskUsedSince(q: Queryable, id: string, at: Date): Promise<boolean> {
  const { rows } = await q.query(
    "SELECT 1 FROM compute_jobs WHERE disk_id = $1 AND (ended_at IS NULL OR ended_at > $2) LIMIT 1",
    [id, at],
  );
  return rows.length > 0;
}

/** Disks by id, any status, for the sweep. */
export async function disksByIds(q: Queryable, ids: string[]): Promise<Map<string, ComputeDisk>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<DiskRow>(
    `SELECT ${COLUMNS} FROM compute_disks d WHERE d.id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, toDisk(r)]));
}

/** Count one attempt to make the disk. False when another pass did it first. */
export async function markDiskAttempt(q: Queryable, id: string, seen: number): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE compute_disks SET create_attempts = create_attempts + 1
     WHERE id = $1 AND status = 'creating' AND create_attempts = $2 RETURNING id`,
    [id, seen],
  );
  return rows.length === 1;
}

/** The disk exists: charge its first day, which starts now. */
export async function activateDisk(db: Db, id: string, volumeId: string, now: Date): Promise<void> {
  await db.tx(async (q) => {
    const disk = await lockDisk(q, id);
    if (disk?.status !== "creating") return;
    await settleIn(q, disk.reservationId, disk.pricePerDayMicro);
    await q.query(
      "UPDATE compute_disks SET status = 'ready', provider_volume_id = $2, paid_until = $3 WHERE id = $1",
      [id, volumeId, new Date(now.getTime() + DAY_MS)],
    );
  });
}

/** The disk could not be made: give the first day back. */
export async function failDisk(db: Db, id: string): Promise<void> {
  await db.tx(async (q) => {
    const disk = await lockDisk(q, id);
    if (disk?.status !== "creating") return;
    await settleIn(q, disk.reservationId, 0n);
    await q.query(
      "UPDATE compute_disks SET status = 'failed', end_reason = 'create_failed', ended_at = now() WHERE id = $1",
      [id],
    );
  });
}

/** Charge the next day if it is due. "unpaid" when the credit does not cover it: nothing changes then. */
export async function chargeDiskDay(db: Db, id: string, now: Date): Promise<"paid" | "unpaid"> {
  try {
    await db.tx(async (q) => {
      const disk = await lockDisk(q, id);
      if (disk?.status !== "ready" || !disk.paidUntil || disk.paidUntil > now) return;
      const reservationId = await reserveIn(q, {
        accountId: disk.accountId,
        amount: disk.pricePerDayMicro,
        purpose: "disk",
        key: `disk:${id}:${disk.paidUntil.getTime()}`,
      });
      await settleIn(q, reservationId, disk.pricePerDayMicro);
      await q.query("UPDATE compute_disks SET paid_until = $2 WHERE id = $1", [
        id,
        new Date(disk.paidUntil.getTime() + DAY_MS),
      ]);
    });
    return "paid";
  } catch (err) {
    if (err instanceof InsufficientCreditError) return "unpaid";
    throw err;
  }
}

export async function markDiskDeleted(q: Queryable, id: string): Promise<void> {
  await q.query(
    "UPDATE compute_disks SET status = 'deleted', ended_at = now() WHERE id = $1 AND status = 'deleting'",
    [id],
  );
}
