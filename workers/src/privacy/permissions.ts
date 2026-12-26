import { addSpenders, permissionCoverage, type Db, type SpenderCount } from "@noderune/db";
import { RangeRefusedError } from "@noderune/privacy";

export interface PermissionSource {
  /** Highest block safe to read. */
  targetBlock(): Promise<bigint>;
  /** Who was allowed to take which token in [from, to]. Throws RangeRefusedError when it holds too much. */
  spenders(fromBlock: bigint, toBlock: bigint): Promise<SpenderCount[]>;
}

export interface PermissionIndexDeps {
  db: Db;
  chainId: number;
  source: PermissionSource;
  /** Kept between passes, so the size that worked last time is where the next pass starts. */
  pace: { blocks: bigint };
  maxWindow?: bigint;
  minWindow?: bigint;
  /** Reads into the past per pass. New blocks always come first. */
  olderReads?: number;
  /** Between two reads: the RPC allows about one per second, and payments come first. */
  pause?: () => Promise<void>;
}

/** The RPC allows 30,000 blocks per read when no contract is named. */
export const MAX_WINDOW = 30_000n;
const MIN_WINDOW = 50n;

/** Adds up the logs of one read: a busy app shows up thousands of times. */
export function countSpenders(logs: { token: string; spender: string }[]): SpenderCount[] {
  const counts = new Map<string, SpenderCount>();
  for (const l of logs) {
    const token = l.token.toLowerCase();
    const spender = l.spender.toLowerCase();
    const known = counts.get(token + spender);
    if (known) known.seen++;
    else counts.set(token + spender, { token, spender, seen: 1 });
  }
  return [...counts.values()];
}

/**
 * One pass: first everything new, then a few steps into the past, until block 0 is reached.
 * Each step and the stretch it covers are written together, so a crash loses at most one read.
 */
export async function indexPermissions(d: PermissionIndexDeps): Promise<{ reads: number; done: boolean }> {
  const max = d.maxWindow ?? MAX_WINDOW;
  const min = d.minWindow ?? MIN_WINDOW;
  const target = await d.source.targetBlock();
  let covered = await permissionCoverage(d.db, d.chainId);
  let reads = 0;
  let older = d.olderReads ?? 10;

  /** Reads the window next to `edge`, smaller and smaller until the RPC accepts it. */
  const step = async (edge: bigint, forward: boolean, end: bigint) => {
    for (;;) {
      const span = d.pace.blocks - 1n;
      const range = forward
        ? { fromBlock: edge, toBlock: edge + span < end ? edge + span : end }
        : { fromBlock: edge - span > end ? edge - span : end, toBlock: edge };
      if (reads++ > 0) await d.pause?.();
      let found: SpenderCount[];
      try {
        found = await d.source.spenders(range.fromBlock, range.toBlock);
      } catch (err) {
        if (!(err instanceof RangeRefusedError) || d.pace.blocks <= min) throw err;
        d.pace.blocks = d.pace.blocks / 2n > min ? d.pace.blocks / 2n : min;
        continue;
      }
      if (!(await addSpenders(d.db, d.chainId, range, found)))
        throw new Error("another worker moved the permission index");
      const total = found.reduce((n, f) => n + f.seen, 0);
      if (total < 4_000 && d.pace.blocks < max)
        d.pace.blocks = d.pace.blocks * 2n < max ? d.pace.blocks * 2n : max;
      return range;
    }
  };

  if (!covered) covered = await step(target, false, 0n);
  // After a long stop there can be a lot of new blocks: a bounded number per pass keeps shutdown quick.
  for (let i = 0; i < 20 && covered.toBlock < target; i++)
    covered = { ...covered, toBlock: (await step(covered.toBlock + 1n, true, target)).toBlock };
  while (older-- > 0 && covered.fromBlock > 0n)
    covered = { ...covered, fromBlock: (await step(covered.fromBlock - 1n, false, 0n)).fromBlock };
  return { reads, done: covered.fromBlock === 0n && covered.toBlock >= target };
}
