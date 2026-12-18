import { getAddress, parseAbiItem, type Address, type PublicClient } from "viem";
import { chainOrder, type Coverage, type TransferEvent } from "./footprint.js";
import { TooLateError, type Pacer } from "./pacer.js";

/** The RPC refused the range as too large or too slow: retry it in halves. Any other error is not retried. */
export class RangeRefusedError extends Error {}

const REFUSED =
  /exceeds limit|timed out|only \d+ are allowed|narrow the block range|query spans|too many results|response size/i;

/** True when an RPC error means "this range is too big", as opposed to a rate limit or outage. */
export function isRangeRefused(err: unknown): boolean {
  return REFUSED.test(`${(err as { details?: string })?.details ?? ""} ${(err as Error)?.message ?? ""}`);
}

/** What footprint needs from a chain. A HyperSync or indexer source can implement it later. */
export interface LogReader {
  head(): Promise<bigint>;
  /** ERC-20 Transfer logs of one token where `who` is the sender or the receiver. Throws RangeRefusedError when the range is too big. */
  transferLogs(
    token: Address,
    fromBlock: bigint,
    toBlock: bigint,
    side: "from" | "to",
    who: Address,
    /** Not worth sending after this time (ms). */
    notAfter?: number,
  ): Promise<TransferEvent[]>;
  blockTime(block: bigint): Promise<number>;
  sentCount(who: Address): Promise<number>;
}

export interface CollectOptions {
  tokens: Address[];
  fromBlock: bigint;
  /** Last block to read (default: the reader's head). */
  toBlock?: bigint;
  /** Largest range per request; the official RPC allows 10M blocks with one address filter. */
  windowBlocks?: bigint;
  /** A refused range is split in halves down to this size, then given up (coverage incomplete). */
  minWindowBlocks?: bigint;
  maxEvents?: number;
  maxCalls?: number;
  /** Stop starting new reads after this long; what was read so far is returned as incomplete. */
  deadlineMs?: number;
  /** Pause before the one retry of a read that failed for another reason than its size (e.g. 429). */
  retryDelayMs?: number;
  wait?: (ms: number) => Promise<void>;
  /** Requests in flight at once (default 8). */
  concurrency?: number;
  now?: () => number;
  /** How many of the newest distinct blocks get a timestamp (one RPC call each). */
  timestampBlocks?: number;
}

export interface Activity {
  events: TransferEvent[];
  sentCount: number;
  coverage: Coverage;
}

/** Looks up when the newest blocks were made, four at a time to stay friendly to the RPC. */
export async function addTimestamps(
  events: TransferEvent[],
  blockTime: (block: bigint) => Promise<number>,
  o: { blocks?: number; until?: () => boolean } = {},
): Promise<void> {
  const newest = [...new Set(events.map((e) => e.blockNumber))]
    .sort((a, b) => (a < b ? 1 : -1))
    .slice(0, o.blocks ?? 48);
  const times = new Map<bigint, number>();
  for (let i = 0; i < newest.length && (o.until?.() ?? true); i += 4) {
    await Promise.all(
      newest.slice(i, i + 4).map(async (b) => {
        try {
          times.set(b, await blockTime(b));
        } catch {
          /* no timestamp: the time-zone rule just sees fewer samples */
        }
      }),
    );
  }
  for (const e of events) {
    const t = times.get(e.blockNumber);
    if (t !== undefined) e.timestamp = t;
  }
}

/**
 * Reads a wallet's token transfers oldest first, so the first funder is found even when the
 * cap cuts the rest. Bounded in calls and events: a busy address returns a partial picture
 * marked `complete: false`, never an unbounded scan.
 */
export async function collectActivity(reader: LogReader, who: Address, o: CollectOptions): Promise<Activity> {
  const me = getAddress(who);
  const window = o.windowBlocks ?? 10_000_000n;
  const minWindow = o.minWindowBlocks ?? 10_000n;
  const maxEvents = o.maxEvents ?? 2_000;
  let calls = o.maxCalls ?? 200;
  let complete = true;
  const now = o.now ?? Date.now;
  const deadline = now() + (o.deadlineMs ?? 25_000);
  const head = o.toBlock ?? (await reader.head());
  let collected = 0;

  const wait = o.wait ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));

  async function read(
    token: Address,
    from: bigint,
    to: bigint,
    side: "from" | "to",
    out: TransferEvent[],
    retried = false,
  ): Promise<void> {
    if (collected >= maxEvents || calls <= 0 || now() > deadline) return void (complete = false);
    calls--;
    let logs: TransferEvent[];
    try {
      logs = await reader.transferLogs(token, from, to, side, me, deadline);
    } catch (err) {
      if (err instanceof TooLateError) return void (complete = false);
      // Halving only helps a range that was too big. On a rate limit or outage it would just
      // multiply requests against a struggling RPC: wait once and retry the same range, then
      // give up on this part.
      if (!(err instanceof RangeRefusedError)) {
        const delay = o.retryDelayMs ?? 10_000;
        if (retried || now() + delay > deadline) return void (complete = false);
        await wait(delay);
        return read(token, from, to, side, out, true);
      }
      if (to - from + 1n <= minWindow) return void (complete = false);
      const mid = from + (to - from) / 2n;
      await read(token, from, mid, side, out);
      await read(token, mid + 1n, to, side, out);
      return;
    }
    out.push(...logs);
    collected += logs.length;
  }

  // Oldest windows first, several requests at a time: a quiet wallet needs ~60 small reads,
  // which one by one would run into the deadline. No new read starts once the cap is reached.
  const tasks: { token: Address; from: bigint; to: bigint; side: "from" | "to"; out: TransferEvent[] }[] = [];
  for (let start = o.fromBlock; start <= head; start += window) {
    const end = start + window - 1n < head ? start + window - 1n : head;
    for (const token of o.tokens)
      for (const side of ["from", "to"] as const) tasks.push({ token, from: start, to: end, side, out: [] });
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(o.concurrency ?? 8, tasks.length) }, async () => {
      while (next < tasks.length) {
        const t = tasks[next++]!;
        await read(t.token, t.from, t.to, t.side, t.out);
      }
    }),
  );

  const seen = new Set<string>();
  let events: TransferEvent[] = [];
  for (const t of tasks)
    for (const l of t.out) {
      const key = `${l.txHash}:${l.logIndex}`;
      if (seen.has(key)) continue; // a self-transfer shows up on both sides
      seen.add(key);
      events.push(l);
    }
  events.sort(chainOrder);
  if (events.length > maxEvents) {
    events = events.slice(0, maxEvents);
    complete = false;
  }
  await addTimestamps(events, (b) => reader.blockTime(b), {
    ...(o.timestampBlocks !== undefined ? { blocks: o.timestampBlocks } : {}),
    until: () => now() <= deadline,
  });

  return {
    events,
    sentCount: await reader.sentCount(me),
    coverage: { tokens: o.tokens, fromBlock: o.fromBlock, toBlock: head, complete, nativeTransfers: false },
  };
}

const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/** LogReader over a viem client (the official RPC, which allows wide single-address ranges). */
export function viemLogReader(client: PublicClient, pacer?: Pacer): LogReader {
  return {
    head: () => client.getBlockNumber(),
    async transferLogs(token, fromBlock, toBlock, side, who, notAfter) {
      await pacer?.take(notAfter);
      let logs;
      try {
        logs = await client.getLogs({
          address: token,
          event: transferEvent,
          args: side === "from" ? { from: who } : { to: who },
          fromBlock,
          toBlock,
          strict: true,
        });
      } catch (err) {
        if (isRangeRefused(err)) throw new RangeRefusedError("range refused");
        throw err;
      }
      return logs.map((l) => ({
        token: getAddress(l.address),
        from: getAddress(l.args.from),
        to: getAddress(l.args.to),
        value: l.args.value,
        blockNumber: l.blockNumber,
        logIndex: l.logIndex,
        txHash: l.transactionHash,
      }));
    },
    async blockTime(block) {
      return Number((await client.getBlock({ blockNumber: block })).timestamp);
    },
    sentCount: (who) => client.getTransactionCount({ address: who }),
  };
}
