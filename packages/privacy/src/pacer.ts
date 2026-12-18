/**
 * Spaces calls out over time, shared by every caller in the process. The chain's RPC rate-limits
 * wide log queries per IP (~1/s measured), and the payments watcher shares that IP: footprint
 * reads must leave it room.
 */
export interface Pacer {
  /** Waits for a turn. With a deadline (ms, same clock), a turn that would come too late is not taken. */
  take(notAfter?: number): Promise<void>;
}

/** The next turn comes after the caller's deadline. */
export class TooLateError extends Error {
  override name = "TooLateError";
}

export function createPacer(
  intervalMs: number,
  now: () => number = Date.now,
  wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
): Pacer {
  let nextAt = 0;
  return {
    async take(notAfter) {
      const t = now();
      const at = Math.max(t, nextAt);
      if (notAfter !== undefined && at > notAfter) throw new TooLateError();
      nextAt = at + intervalMs;
      if (at > t) await wait(at - t);
    },
  };
}
