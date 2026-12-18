/**
 * GPU rental money math, in integer micro-USD. Every rounding favours Noderune by at most
 * one micro-dollar or one started minute, so the provider bill is always covered.
 */

export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Container disk: $0.10 per GB per month while running (Runpod list price), per hour. */
const DISK_MICRO_PER_GB_MONTH = 100_000n;
const HOURS_PER_MONTH = 730n;

export function diskCostPerHourMicro(diskGb: number): bigint {
  return ceilDiv(BigInt(diskGb) * DISK_MICRO_PER_GB_MONTH, HOURS_PER_MONTH);
}

/** What Noderune pays per hour for one machine: GPU list price plus its disk. */
export function costPerHourMicro(gpuCostPerHourMicro: bigint, diskGb: number): bigint {
  return gpuCostPerHourMicro + diskCostPerHourMicro(diskGb);
}

/** What the renter pays per hour: cost times the markup (basis points, 13000 = x1.3). */
export function pricePerHourMicro(costPerHour: bigint, markupBps: number): bigint {
  if (!Number.isInteger(markupBps) || markupBps < 10_000)
    throw new Error("markup must be at least 10000 bps");
  return ceilDiv(costPerHour * BigInt(markupBps), 10_000n);
}

/** Credit held when a rental starts: the full price of the longest run the renter chose. */
export function reservationFor(maxSeconds: number, pricePerHour: bigint): bigint {
  if (!Number.isInteger(maxSeconds) || maxSeconds <= 0 || maxSeconds % 60 !== 0)
    throw new Error("maxSeconds must be whole minutes");
  return ceilDiv(pricePerHour * BigInt(maxSeconds), 3600n);
}

/**
 * Seconds to bill: from the moment the machine was running to the moment Noderune decided
 * to stop it, rounded up to whole minutes (one minute at least) and never above maxSeconds.
 * Boot time before "running" is not billed to the renter.
 */
export function billableSeconds(startedAt: Date, endedAt: Date, maxSeconds: number): number {
  const raw = Math.max(0, Math.ceil((endedAt.getTime() - startedAt.getTime()) / 1000));
  const minutes = Math.max(1, Math.ceil(raw / 60));
  return Math.min(minutes * 60, maxSeconds);
}

/** Charge for billable seconds. Equals reservationFor() when the run used all of maxSeconds. */
export function chargeFor(seconds: number, pricePerHour: bigint): bigint {
  if (seconds <= 0) return 0n;
  return ceilDiv(pricePerHour * BigInt(seconds), 3600n);
}
