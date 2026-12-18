import { randomUUID } from "node:crypto";
import { big, type Db, type Queryable } from "./db.js";
import { reserveIn, settleIn } from "./ledger.js";

export type ComputeProviderName = "mock" | "runpod";
export type ComputeJobStatus = "queued" | "launching" | "running" | "stopping" | "stopped" | "failed";
export type ComputeStopReason =
  | "user"
  | "deadline"
  | "provider_exited"
  | "provider_lost"
  | "launch_failed"
  | "no_capacity"
  | "boot_timeout"
  | "disabled"
  | "capital"
  | "tampered";

export const OPEN_JOB_STATUSES: readonly ComputeJobStatus[] = ["queued", "launching", "running", "stopping"];

export interface ComputeOffer {
  provider: ComputeProviderName;
  offerId: string;
  gpuTypeId: string;
  name: string;
  memoryGb: number;
  /** Disk size the price includes; a rental of this offer launches exactly this disk. */
  diskGb: number;
  costPerHourMicro: bigint;
  pricePerHourMicro: bigint;
  availability: "high" | "medium" | "low" | "none" | "unknown";
  updatedAt: Date;
}

export interface ComputeJob {
  id: string;
  accountId: string;
  provider: ComputeProviderName;
  offerId: string;
  gpuTypeId: string;
  imageId: string;
  diskGb: number;
  sshPublicKey: string | null;
  costPerHourMicro: bigint;
  pricePerHourMicro: bigint;
  maxSeconds: number;
  reservationId: string;
  status: ComputeJobStatus;
  stopReason: ComputeStopReason | null;
  providerJobId: string | null;
  providerStopAt: Date | null;
  launchAttempts: number;
  launchStartedAt: Date | null;
  startedAt: Date | null;
  stopRequestedAt: Date | null;
  billingEndAt: Date | null;
  endedAt: Date | null;
  ssh: { host: string; port: number; username: string } | null;
  billedSeconds: number | null;
  chargedMicro: bigint | null;
  createdAt: Date;
}

export class ComputeLimitError extends Error {
  constructor(readonly reason: "open_job_exists" | "capital" | "not_running" | "too_late" | "max_length") {
    super(reason);
  }
}

const date = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

const JOB_COLUMNS = `id, account_id, provider, offer_id, gpu_type_id, image_id, disk_gb, ssh_public_key,
  cost_per_hour_micro::text AS cost, price_per_hour_micro::text AS price, max_seconds, reservation_id, status,
  stop_reason, provider_job_id, provider_stop_at, launch_attempts, launch_started_at, started_at,
  stop_requested_at, billing_end_at, ended_at, ssh_host, ssh_port, ssh_user, billed_seconds,
  charged_micro::text AS charged, created_at`;

interface JobRow {
  id: string;
  account_id: string;
  provider: ComputeProviderName;
  offer_id: string;
  gpu_type_id: string;
  image_id: string;
  disk_gb: number;
  ssh_public_key: string | null;
  cost: string;
  price: string;
  max_seconds: number;
  reservation_id: string;
  status: ComputeJobStatus;
  stop_reason: ComputeStopReason | null;
  provider_job_id: string | null;
  provider_stop_at: Date | null;
  launch_attempts: number;
  launch_started_at: Date | null;
  started_at: Date | null;
  stop_requested_at: Date | null;
  billing_end_at: Date | null;
  ended_at: Date | null;
  ssh_host: string | null;
  ssh_port: number | null;
  ssh_user: string | null;
  billed_seconds: number | null;
  charged: string | null;
  created_at: Date;
}

function toJob(r: JobRow): ComputeJob {
  return {
    id: r.id,
    accountId: r.account_id,
    provider: r.provider,
    offerId: r.offer_id,
    gpuTypeId: r.gpu_type_id,
    imageId: r.image_id,
    diskGb: Number(r.disk_gb),
    sshPublicKey: r.ssh_public_key,
    costPerHourMicro: BigInt(r.cost),
    pricePerHourMicro: BigInt(r.price),
    maxSeconds: Number(r.max_seconds),
    reservationId: r.reservation_id,
    status: r.status,
    stopReason: r.stop_reason,
    providerJobId: r.provider_job_id,
    providerStopAt: date(r.provider_stop_at),
    launchAttempts: Number(r.launch_attempts),
    launchStartedAt: date(r.launch_started_at),
    startedAt: date(r.started_at),
    stopRequestedAt: date(r.stop_requested_at),
    billingEndAt: date(r.billing_end_at),
    endedAt: date(r.ended_at),
    ssh:
      r.ssh_host && r.ssh_user ? { host: r.ssh_host, port: Number(r.ssh_port), username: r.ssh_user } : null,
    billedSeconds: r.billed_seconds === null ? null : Number(r.billed_seconds),
    chargedMicro: r.charged === null ? null : BigInt(r.charged),
    createdAt: new Date(r.created_at),
  };
}

// ---- Offers ----

/** Replace a provider's offer list with a fresh catalog read. */
export async function replaceOffers(
  db: Db,
  provider: ComputeProviderName,
  offers: Omit<ComputeOffer, "provider" | "updatedAt">[],
): Promise<void> {
  await db.tx(async (q) => {
    await q.query("DELETE FROM compute_offers WHERE provider = $1", [provider]);
    for (const o of offers) {
      await q.query(
        `INSERT INTO compute_offers (provider, offer_id, gpu_type_id, name, memory_gb, disk_gb, cost_per_hour_micro, price_per_hour_micro, availability)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          provider,
          o.offerId,
          o.gpuTypeId,
          o.name,
          o.memoryGb,
          o.diskGb,
          big(o.costPerHourMicro),
          big(o.pricePerHourMicro),
          o.availability,
        ],
      );
    }
  });
}

/** Offers read from the provider within the last `maxAgeSeconds`. Stale prices are never sold. */
export async function listOffers(
  q: Queryable,
  provider: ComputeProviderName,
  maxAgeSeconds: number,
): Promise<ComputeOffer[]> {
  const { rows } = await q.query<{
    provider: ComputeProviderName;
    offer_id: string;
    gpu_type_id: string;
    name: string;
    memory_gb: number;
    disk_gb: number;
    cost: string;
    price: string;
    availability: ComputeOffer["availability"];
    updated_at: Date;
  }>(
    `SELECT provider, offer_id, gpu_type_id, name, memory_gb, disk_gb, cost_per_hour_micro::text AS cost,
            price_per_hour_micro::text AS price, availability, updated_at
     FROM compute_offers
     WHERE provider = $1 AND updated_at > now() - make_interval(secs => $2)
     ORDER BY price_per_hour_micro, offer_id`,
    [provider, maxAgeSeconds],
  );
  return rows.map((r) => ({
    provider: r.provider,
    offerId: r.offer_id,
    gpuTypeId: r.gpu_type_id,
    name: r.name,
    memoryGb: Number(r.memory_gb),
    diskGb: Number(r.disk_gb),
    costPerHourMicro: BigInt(r.cost),
    pricePerHourMicro: BigInt(r.price),
    availability: r.availability,
    updatedAt: new Date(r.updated_at),
  }));
}

// ---- Jobs: renter side ----

export interface NewComputeJob {
  accountId: string;
  provider: ComputeProviderName;
  offerId: string;
  gpuTypeId: string;
  imageId: string;
  diskGb: number;
  sshPublicKey: string;
  costPerHourMicro: bigint;
  pricePerHourMicro: bigint;
  maxSeconds: number;
  /** Credit held now: the price of the full maxSeconds. */
  reserveMicro: bigint;
  capitalMicro: bigint;
}

/**
 * Hold the credit and record the rental in one transaction. Fails with ComputeLimitError when
 * the account already has an open rental or the capital limit would be exceeded, and with
 * InsufficientCreditError when the balance is too low.
 */
/**
 * Seconds a machine may run on the provider beyond its rental length (boot allowance plus the
 * stop backstop). The capital limit counts them, so the cap is the most the provider can bill.
 */
export const COMPUTE_SLACK_SECONDS = 20 * 60;

export async function createComputeJob(db: Db, input: NewComputeJob): Promise<ComputeJob> {
  return db.tx(async (q) => {
    // Serialise every new rental so two orders cannot both fit under the capital limit.
    await q.query("SELECT pg_advisory_xact_lock(4663001)");
    const open = await q.query(
      "SELECT 1 FROM compute_jobs WHERE account_id = $1 AND status IN ('queued','launching','running','stopping')",
      [input.accountId],
    );
    if (open.rows.length > 0) throw new ComputeLimitError("open_job_exists");
    const committed = await q.query<{ total: string }>(
      `SELECT COALESCE(SUM(CEIL(cost_per_hour_micro::numeric * (max_seconds + $1) / 3600)), 0)::text AS total
       FROM compute_jobs WHERE status IN ('queued','launching','running','stopping')`,
      [COMPUTE_SLACK_SECONDS],
    );
    const worst = (input.costPerHourMicro * BigInt(input.maxSeconds + COMPUTE_SLACK_SECONDS) + 3599n) / 3600n;
    if (BigInt(committed.rows[0]!.total) + worst > input.capitalMicro) throw new ComputeLimitError("capital");

    const id = randomUUID();
    const reservationId = await reserveIn(q, {
      accountId: input.accountId,
      amount: input.reserveMicro,
      purpose: "gpu",
      key: `compute:${id}`,
    });
    const { rows } = await q.query<JobRow>(
      `INSERT INTO compute_jobs (id, account_id, provider, offer_id, gpu_type_id, image_id, disk_gb, ssh_public_key,
                                 cost_per_hour_micro, price_per_hour_micro, max_seconds, reservation_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING ${JOB_COLUMNS}`,
      [
        id,
        input.accountId,
        input.provider,
        input.offerId,
        input.gpuTypeId,
        input.imageId,
        input.diskGb,
        input.sshPublicKey,
        big(input.costPerHourMicro),
        big(input.pricePerHourMicro),
        input.maxSeconds,
        reservationId,
      ],
    );
    return toJob(rows[0]!);
  });
}

export async function getComputeJob(q: Queryable, id: string): Promise<ComputeJob | null> {
  const { rows } = await q.query<JobRow>(`SELECT ${JOB_COLUMNS} FROM compute_jobs WHERE id = $1`, [id]);
  return rows[0] ? toJob(rows[0]) : null;
}

export async function listComputeJobs(q: Queryable, accountId: string, limit: number): Promise<ComputeJob[]> {
  const { rows } = await q.query<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM compute_jobs WHERE account_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [accountId, limit],
  );
  return rows.map(toJob);
}

export interface ComputeExtension {
  jobId: string;
  accountId: string;
  extraSeconds: number;
  /** Longest total length allowed. */
  maxTotalSeconds: number;
  /** Hold for the new total length, at the price locked when the rental was ordered. */
  reserveFor(totalSeconds: number, pricePerHourMicro: bigint): bigint;
  /** Extra provider cost of the extension, counted against the capital limit. */
  extraWorstCostMicro(costPerHourMicro: bigint): bigint;
  capitalMicro: bigint;
  now: Date;
}

/**
 * Lengthen a running rental. The old hold is released and a hold for the new total is taken in
 * the same transaction, so the renter either pays for the whole new length up front or nothing
 * changes. Refused with less than a minute left: the worker may already be stopping it.
 */
export async function extendComputeJob(db: Db, x: ComputeExtension): Promise<ComputeJob | null> {
  return db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(4663001)");
    const { rows } = await q.query<JobRow>(
      `SELECT ${JOB_COLUMNS} FROM compute_jobs WHERE id = $1 AND account_id = $2 FOR UPDATE`,
      [x.jobId, x.accountId],
    );
    const job = rows[0] ? toJob(rows[0]) : null;
    if (!job) return null;
    if (job.status !== "running" || job.stopRequestedAt || !job.startedAt)
      throw new ComputeLimitError("not_running");
    if (job.startedAt.getTime() + job.maxSeconds * 1000 - x.now.getTime() < 60_000)
      throw new ComputeLimitError("too_late");
    const total = job.maxSeconds + x.extraSeconds;
    if (total > x.maxTotalSeconds) throw new ComputeLimitError("max_length");
    const committed = await q.query<{ total: string }>(
      `SELECT COALESCE(SUM(CEIL(cost_per_hour_micro::numeric * (max_seconds + $1) / 3600)), 0)::text AS total
       FROM compute_jobs WHERE status IN ('queued','launching','running','stopping')`,
      [COMPUTE_SLACK_SECONDS],
    );
    if (BigInt(committed.rows[0]!.total) + x.extraWorstCostMicro(job.costPerHourMicro) > x.capitalMicro)
      throw new ComputeLimitError("capital");

    await settleIn(q, job.reservationId, 0n);
    const reservationId = await reserveIn(q, {
      accountId: x.accountId,
      amount: x.reserveFor(total, job.pricePerHourMicro),
      purpose: "gpu",
      key: `compute:${job.id}:${total}`,
    });
    const updated = await q.query<JobRow>(
      `UPDATE compute_jobs SET max_seconds = $2, reservation_id = $3, updated_at = now() WHERE id = $1 RETURNING ${JOB_COLUMNS}`,
      [job.id, total, reservationId],
    );
    return toJob(updated.rows[0]!);
  });
}

/** Record that the provider-side automatic stop now sits at `at`. */
export async function setProviderStopAt(q: Queryable, id: string, at: Date): Promise<void> {
  await q.query("UPDATE compute_jobs SET provider_stop_at = $2, updated_at = now() WHERE id = $1", [id, at]);
}

/** Ask the worker to stop an open rental. Returns false when it is not open or not the caller's. */
export async function requestComputeStop(
  q: Queryable,
  id: string,
  accountId: string,
  at: Date,
): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE compute_jobs SET stop_requested_at = COALESCE(stop_requested_at, $3), updated_at = now()
     WHERE id = $1 AND account_id = $2 AND status IN ('queued','launching','running','stopping')
     RETURNING id`,
    [id, accountId, at],
  );
  return rows.length === 1;
}

// ---- Jobs: worker side ----

export async function openComputeJobs(q: Queryable): Promise<ComputeJob[]> {
  const { rows } = await q.query<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM compute_jobs WHERE status IN ('queued','launching','running','stopping') ORDER BY created_at`,
  );
  return rows.map(toJob);
}

/** Look up jobs by id for the orphan sweep (any status). */
export async function computeJobsByIds(q: Queryable, ids: string[]): Promise<Map<string, ComputeJob>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM compute_jobs WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, toJob(r)]));
}

/**
 * Claim one launch attempt. From "queued", or a retry of a "launching" job that has no machine
 * yet and is still on the attempt the caller saw: two overlapping passes can never both launch.
 * A rental the renter already cancelled is never claimed. provider_stop_at is fixed on the first try.
 * `at` is the worker clock: every time compared by the worker comes from the same clock.
 */
export async function markLaunching(
  q: Queryable,
  id: string,
  providerStopAt: Date,
  from: { status: "queued" } | { status: "launching"; attempts: number },
  at: Date,
): Promise<ComputeJob | null> {
  const guard =
    from.status === "queued"
      ? "status = 'queued'"
      : "status = 'launching' AND provider_job_id IS NULL AND launch_attempts = $4";
  const { rows } = await q.query<JobRow>(
    `UPDATE compute_jobs
     SET status = 'launching', launch_attempts = launch_attempts + 1,
         launch_started_at = COALESCE(launch_started_at, $3),
         provider_stop_at = COALESCE(provider_stop_at, $2), updated_at = now()
     WHERE id = $1 AND stop_requested_at IS NULL AND ${guard}
     RETURNING ${JOB_COLUMNS}`,
    from.status === "queued" ? [id, providerStopAt, at] : [id, providerStopAt, at, from.attempts],
  );
  return rows[0] ? toJob(rows[0]) : null;
}

/** Record the provider's machine id. The SSH key is no longer needed and is dropped. */
export async function setProviderJobId(q: Queryable, id: string, providerJobId: string): Promise<void> {
  await q.query(
    `UPDATE compute_jobs SET provider_job_id = $2, ssh_public_key = NULL, updated_at = now()
     WHERE id = $1 AND status = 'launching' AND (provider_job_id IS NULL OR provider_job_id = $2)`,
    [id, providerJobId],
  );
}

/** launching -> running. False when the renter cancelled meanwhile: that rental is never billed. */
export async function markRunning(
  q: Queryable,
  id: string,
  startedAt: Date,
  ssh: { host: string; port: number; username: string },
): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE compute_jobs SET status = 'running', started_at = $2, ssh_host = $3, ssh_port = $4, ssh_user = $5, updated_at = now()
     WHERE id = $1 AND status = 'launching' AND stop_requested_at IS NULL
     RETURNING id`,
    [id, startedAt, ssh.host, ssh.port, ssh.username],
  );
  return rows.length === 1;
}

export async function updateSsh(
  q: Queryable,
  id: string,
  ssh: { host: string; port: number; username: string } | null,
): Promise<void> {
  await q.query(
    `UPDATE compute_jobs SET ssh_host = $2, ssh_port = $3, ssh_user = $4, updated_at = now() WHERE id = $1 AND status = 'running'`,
    [id, ssh?.host ?? null, ssh?.port ?? null, ssh?.username ?? null],
  );
}

/** running/launching -> stopping. Billing ends at `billingEndAt` whatever the provider does next. */
export async function markStopping(
  q: Queryable,
  id: string,
  reason: ComputeStopReason,
  billingEndAt: Date,
  /** Only if the rental length is still this (a deadline stop must not race an extension). */
  expectMaxSeconds?: number,
): Promise<boolean> {
  const { rows } = await q.query(
    `UPDATE compute_jobs SET status = 'stopping', stop_reason = COALESCE(stop_reason, $2),
            billing_end_at = COALESCE(billing_end_at, $3), ssh_host = NULL, ssh_port = NULL, ssh_user = NULL, updated_at = now()
     WHERE id = $1 AND status IN ('launching', 'running') AND ($4::integer IS NULL OR max_seconds = $4)
     RETURNING id`,
    [id, reason, billingEndAt, expectMaxSeconds ?? null],
  );
  return rows.length === 1;
}

/**
 * Close a rental: settle the reservation with `chargeMicro` (0 when the machine never ran)
 * and mark the job stopped or failed. Idempotent: a closed job is returned unchanged.
 */
export async function finishComputeJob(
  db: Db,
  id: string,
  outcome: {
    status: "stopped" | "failed";
    reason: ComputeStopReason;
    billedSeconds: number;
    chargeMicro: bigint;
  },
): Promise<ComputeJob> {
  return db.tx(async (q) => {
    const { rows } = await q.query<JobRow>(
      `SELECT ${JOB_COLUMNS} FROM compute_jobs WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const job = rows[0] ? toJob(rows[0]) : null;
    if (!job) throw new Error(`Unknown compute job ${id}`);
    if (job.status === "stopped" || job.status === "failed") return job;
    const { charged } = await settleIn(q, job.reservationId, outcome.chargeMicro);
    const updated = await q.query<JobRow>(
      `UPDATE compute_jobs SET status = $2, stop_reason = COALESCE(stop_reason, $3), billed_seconds = $4, charged_micro = $5,
              ended_at = now(), ssh_public_key = NULL, ssh_host = NULL, ssh_port = NULL, ssh_user = NULL, updated_at = now()
       WHERE id = $1 RETURNING ${JOB_COLUMNS}`,
      [id, outcome.status, outcome.reason, outcome.billedSeconds, big(charged)],
    );
    return toJob(updated.rows[0]!);
  });
}
