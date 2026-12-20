import {
  activateDisk,
  chargeDiskDay,
  DAY_MS,
  deleteDisk,
  DiskError,
  diskUsedSince,
  disksByIds,
  disksWithWork,
  failDisk,
  markDiskAttempt,
  markDiskDeleted,
  type ComputeDisk,
} from "@noderune/db";
import { DISK, ProviderError } from "@noderune/compute";
import type { ComputeWorkerDeps } from "./worker.js";

const MAX_CREATE_ATTEMPTS = 3;
const errorText = (err: unknown) => (err instanceof ProviderError ? err.message : "internal");

/** One pass over the kept disks: make new ones, charge days that are due, remove old ones. */
export async function tickDisks(deps: ComputeWorkerDeps): Promise<void> {
  const log = deps.log ?? (() => {});
  const now = deps.now?.() ?? new Date();
  for (const disk of await disksWithWork(deps.db, deps.provider.name, now)) {
    try {
      if (disk.status === "creating") await create(deps, disk, now);
      else if (disk.status === "deleting") await remove(deps, disk);
      else await charge(deps, disk, now);
    } catch (err) {
      log("disk.error", { disk: disk.id, status: disk.status, error: errorText(err) });
    }
  }
}

async function create(deps: ComputeWorkerDeps, disk: ComputeDisk, now: Date): Promise<void> {
  const log = deps.log ?? (() => {});
  // The reply to an earlier attempt may have been lost: use that disk before making another.
  if (disk.createAttempts > 0) {
    const made = (await deps.provider.listVolumes()).find((v) => v.clientRef === disk.id);
    if (made) return activateDisk(deps.db, disk.id, made.id, now);
  }
  if (deps.config.COMPUTE_PROVIDER === "off" || disk.createAttempts >= MAX_CREATE_ATTEMPTS)
    return failDisk(deps.db, disk.id);
  if (!(await markDiskAttempt(deps.db, disk.id, disk.createAttempts))) return;
  try {
    const { id } = await deps.provider.createVolume({
      clientRef: disk.id,
      sizeGb: disk.sizeGb,
      dataCenter: disk.dataCenter,
    });
    await activateDisk(deps.db, disk.id, id, now);
    log("disk.created", { disk: disk.id, sizeGb: disk.sizeGb });
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    log("disk.create_error", { disk: disk.id, error: err.message });
    // Any other answer may have made the disk: the next pass looks for it.
    if (err.code === "rejected" || err.code === "no_capacity" || err.code === "unauthorized")
      await failDisk(deps.db, disk.id);
  }
}

async function remove(deps: ComputeWorkerDeps, disk: ComputeDisk): Promise<void> {
  // The provider refuses while a machine that just stopped still holds it. The next pass tries again.
  if (disk.volumeId) await deps.provider.deleteVolume(disk.volumeId);
  await markDiskDeleted(deps.db, disk.id);
  deps.log?.("disk.deleted", { disk: disk.id, reason: disk.endReason });
}

async function charge(deps: ComputeWorkerDeps, disk: ComputeDisk, now: Date): Promise<void> {
  if ((await chargeDiskDay(deps.db, disk.id, now)) === "paid") return;
  const graceStart = new Date(now.getTime() - DISK.graceDays * DAY_MS);
  if (disk.paidUntil! > graceStart) return;
  // A long rental can hold the money the disk needed. Its owner gets the same days once it is over.
  if (await diskUsedSince(deps.db, disk.id, graceStart)) return;
  try {
    await deleteDisk(deps.db, { id: disk.id, accountId: disk.accountId, reason: "unpaid" });
    deps.log?.("disk.unpaid", { disk: disk.id });
  } catch (err) {
    // A machine still uses it: look again once that rental is over.
    if (!(err instanceof DiskError)) throw err;
  }
}

/**
 * Remove volumes that a lost reply left behind. Only where our own record says the disk is gone or is
 * another volume. One without a record is reported and left alone: it may hold someone's files.
 */
export async function sweepVolumes(deps: ComputeWorkerDeps): Promise<number> {
  const log = deps.log ?? (() => {});
  const volumes = await deps.provider.listVolumes();
  const disks = await disksByIds(deps.db, [...new Set(volumes.map((v) => v.clientRef))]);
  let removed = 0;
  for (const v of volumes) {
    const disk = disks.get(v.clientRef);
    if (!disk) {
      log("disk.unknown_volume", { volume: v.id });
      continue;
    }
    const gone = disk.status === "deleted" || disk.status === "failed";
    const other = disk.status === "ready" && disk.volumeId !== v.id;
    if (!gone && !other) continue;
    try {
      await deps.provider.deleteVolume(v.id);
      removed++;
      log("disk.orphan_removed", { volume: v.id, disk: disk.id });
    } catch (err) {
      log("disk.orphan_remove_failed", { volume: v.id, error: errorText(err) });
    }
  }
  return removed;
}
