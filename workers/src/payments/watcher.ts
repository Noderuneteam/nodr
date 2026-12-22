import { getAddress, isAddressEqual, zeroAddress, type Address } from "viem";
import { usdgToMicro, weiToMicro } from "@noderune/core";
import {
  advanceCursor,
  insertPriceSample,
  listUnpricedDeposits,
  paymentCursorName,
  priceDeposit,
  priceForBlock,
  readCursor,
  recordDeposit,
  type Db,
} from "@noderune/db";

/** One payment seen on-chain, already decoded. */
export interface PaymentLog {
  kind: "ETH" | "USDG";
  /** Contract that emitted the log. Checked against the expected address. */
  emitter: Address;
  /** Account to credit: EthReceived.beneficiary, or Transfer.from for USDG. */
  beneficiary: Address;
  amount: bigint;
  blockNumber: bigint;
  txHash: `0x${string}`;
  logIndex: number;
  removed: boolean;
}

/** Where the watcher reads the chain from. Production wraps viem; tests use a fake. */
export interface PaymentSource {
  /**
   * Highest block the watcher may credit: final enough that it will not be
   * reorganised (the chain's "safe" block, and at least N confirmations deep).
   */
  getTargetBlock(): Promise<bigint>;
  /** Must throw if the provider has not seen `toBlock` yet, rather than return fewer logs. */
  getPaymentLogs(fromBlock: bigint, toBlock: bigint): Promise<PaymentLog[]>;
  /**
   * Same as getPaymentLogs for a single block, read from its receipts. Used when a
   * block holds more logs than the provider's eth_getLogs limit.
   */
  getPaymentLogsFromReceipts?(block: bigint): Promise<PaymentLog[]>;
  /** ETH price at the current head. Must throw rather than guess. */
  sampleEthPrice(): Promise<{ blockNumber: bigint; priceMicro: bigint }>;
  /**
   * The owner of an agent wallet made by our factory, or null for any other address.
   * Must throw if the chain can't answer: a payment credited to the wallet itself would be lost.
   */
  agentWalletOwner?(address: Address): Promise<Address | null>;
  /** Switch to the next provider after a failed tick. Never called in the middle of a tick. */
  rotate?(): void;
}

export interface WatcherOptions {
  db: Db;
  source: PaymentSource;
  chainId: number;
  receiver: Address;
  usdg: Address;
  startBlock: bigint;
  /** Largest block range per getLogs call. Halved automatically on provider errors. */
  maxChunk: bigint;
  /** Ranges read in one tick. */
  maxReads?: number;
  /** Payments below these are ignored: they cost more to process than they are worth. */
  minEthWei?: bigint;
  minUsdgRaw?: bigint;
  /** A price sample this many blocks away from a payment still counts as "at" it. */
  maxPriceGapBlocks?: bigint;
  /** Take a new price sample at most this often. */
  sampleEveryMs?: number;
  /** Mutable state kept between ticks by the caller. */
  state?: { lastSampleMs: number };
  now?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

export const DEFAULT_MIN_ETH_WEI = 10n ** 13n; // 0.00001 ETH
export const DEFAULT_MIN_USDG_RAW = 10_000n; // $0.01
const DEFAULT_MAX_PRICE_GAP_BLOCKS = 3_000n; // ~5 minutes at 100 ms blocks

export interface TickResult {
  fromBlock: bigint | null;
  toBlock: bigint | null;
  deposits: number;
  credited: number;
  priced: number;
}

export class InvalidLogError extends Error {}

/**
 * Reject anything that is not exactly a payment to our receiver. The RPC is a
 * dependency we do not control, so its answers are checked before money moves.
 */
export function validateLog(
  entry: PaymentLog,
  opts: { receiver: Address; usdg: Address },
  range: [bigint, bigint],
): void {
  const expected = entry.kind === "ETH" ? opts.receiver : opts.usdg;
  if (!isAddressEqual(entry.emitter, expected)) {
    throw new InvalidLogError(`${entry.kind} log from unexpected contract ${entry.emitter}`);
  }
  if (entry.blockNumber < range[0] || entry.blockNumber > range[1]) {
    throw new InvalidLogError(
      `Log block ${entry.blockNumber} outside requested range ${range[0]}-${range[1]}`,
    );
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(entry.txHash)) throw new InvalidLogError(`Bad tx hash ${entry.txHash}`);
  if (!Number.isSafeInteger(entry.logIndex) || entry.logIndex < 0)
    throw new InvalidLogError(`Bad log index ${entry.logIndex}`);
  if (entry.amount < 0n) throw new InvalidLogError("Negative amount");
}

/**
 * Record every payment in a block range. USDG is credited at once. ETH is priced
 * from the price samples around its own block; if there is no fair price yet it
 * is stored as unpriced and credited by priceUnpricedDeposits() later, so a
 * missing price never holds back the cursor or other payments.
 * Safe to run again on the same range: deposits are unique per (chain, tx, log index).
 */
export async function processLogs(
  opts: WatcherOptions,
  logs: PaymentLog[],
  range: [bigint, bigint],
): Promise<{ deposits: number; credited: number }> {
  const minEth = opts.minEthWei ?? DEFAULT_MIN_ETH_WEI;
  const minUsdg = opts.minUsdgRaw ?? DEFAULT_MIN_USDG_RAW;
  const maxGap = opts.maxPriceGapBlocks ?? DEFAULT_MAX_PRICE_GAP_BLOCKS;

  const payments = logs.filter((l) => !l.removed);
  for (const l of payments) validateLog(l, opts, range);
  // Deterministic order makes logs and reprocessing easy to follow.
  payments.sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
  );

  let deposits = 0;
  let credited = 0;
  for (const l of payments) {
    if (l.amount < (l.kind === "ETH" ? minEth : minUsdg)) continue;
    if (isAddressEqual(l.beneficiary, zeroAddress)) continue;
    // Our own receiver never pays itself; skip to avoid crediting a contract account.
    if (isAddressEqual(l.beneficiary, opts.receiver)) continue;
    // An agent wallet can't sign in, so what it pays belongs to the balance of its owner.
    const payer = (await opts.source.agentWalletOwner?.(l.beneficiary)) ?? l.beneficiary;

    let usdMicro: bigint | null;
    let ethPriceMicro: bigint | undefined;
    if (l.kind === "ETH") {
      const price = await priceForBlock(opts.db, opts.chainId, l.blockNumber, maxGap);
      usdMicro = price === null ? null : weiToMicro(l.amount, price);
      ethPriceMicro = price ?? undefined;
    } else {
      usdMicro = usdgToMicro(l.amount);
    }

    const result = await recordDeposit(opts.db, {
      chainId: opts.chainId,
      txHash: l.txHash,
      logIndex: l.logIndex,
      blockNumber: l.blockNumber,
      asset: l.kind,
      payer: getAddress(payer),
      amountRaw: l.amount,
      usdMicro,
      ...(ethPriceMicro !== undefined ? { ethPriceMicro } : {}),
    });
    deposits += 1;
    if (result.credited) {
      credited += 1;
      opts.log?.("deposit.credited", {
        asset: l.kind,
        tx: l.txHash,
        logIndex: l.logIndex,
        usdMicro: String(usdMicro),
      });
    } else if (usdMicro === null) {
      opts.log?.("deposit.unpriced", { tx: l.txHash, logIndex: l.logIndex });
    }
  }
  return { deposits, credited };
}

/** Credit ETH deposits that were seen before a fair price was available. */
export async function priceUnpricedDeposits(opts: WatcherOptions, limit = 100): Promise<number> {
  const maxGap = opts.maxPriceGapBlocks ?? DEFAULT_MAX_PRICE_GAP_BLOCKS;
  let priced = 0;
  for (const d of await listUnpricedDeposits(opts.db, opts.chainId, limit)) {
    const price = await priceForBlock(opts.db, opts.chainId, d.blockNumber, maxGap);
    if (price === null) continue;
    const usdMicro = weiToMicro(d.amountRaw, price);
    const done = await priceDeposit(opts.db, {
      chainId: opts.chainId,
      txHash: d.txHash,
      logIndex: d.logIndex,
      usdMicro,
      ethPriceMicro: price,
    });
    if (done) {
      priced += 1;
      opts.log?.("deposit.credited", {
        asset: "ETH",
        tx: d.txHash,
        logIndex: d.logIndex,
        usdMicro: usdMicro.toString(),
        late: true,
      });
    }
  }
  return priced;
}

async function sampleIfDue(opts: WatcherOptions): Promise<void> {
  const now = opts.now?.() ?? Date.now();
  const every = opts.sampleEveryMs ?? 15_000;
  if (opts.state && now - opts.state.lastSampleMs < every) return;
  try {
    const s = await opts.source.sampleEthPrice();
    await insertPriceSample(opts.db, opts.chainId, s.blockNumber, s.priceMicro);
    if (opts.state) opts.state.lastSampleMs = now;
  } catch (err) {
    // No sample this time (pool deviation, bounds, RPC). ETH deposits wait; nothing else does.
    opts.log?.("price.sample_failed", { error: err instanceof Error ? err.name : "unknown" });
  }
}

/**
 * One pass: sample the price, scan from the cursor up to the target block in
 * chunks, then price any deposits that were waiting. Each finished chunk moves
 * the cursor, so a crash loses at most one chunk of work, and that chunk is
 * safe to replay.
 */
export async function tick(opts: WatcherOptions): Promise<TickResult> {
  await sampleIfDue(opts);

  const name = paymentCursorName(opts.chainId, opts.receiver);
  const cursor = await readCursor(opts.db, name);
  const target = await opts.source.getTargetBlock();
  let from = cursor === null ? opts.startBlock : cursor + 1n;
  if (from < opts.startBlock) from = opts.startBlock;

  const first = from;
  const maxChunk = opts.maxChunk > 0n ? opts.maxChunk : 1n;
  let chunk = maxChunk;
  let deposits = 0;
  let credited = 0;
  // A long backlog takes several ticks, so prices are still sampled and a stop is noticed.
  for (let reads = 0; from <= target && reads < (opts.maxReads ?? 200); reads++) {
    const to = from + chunk - 1n > target ? target : from + chunk - 1n;
    let logs: PaymentLog[];
    try {
      logs = await opts.source.getPaymentLogs(from, to);
    } catch (err) {
      if (!isRangeError(err)) throw err;
      if (chunk > 1n) {
        chunk = chunk / 2n;
        opts.log?.("watcher.chunk_shrunk", { chunk: chunk.toString() });
        continue;
      }
      // One block with more logs than the provider will return: read its receipts.
      if (!opts.source.getPaymentLogsFromReceipts) throw err;
      logs = await opts.source.getPaymentLogsFromReceipts(from);
    }
    const r = await processLogs(opts, logs, [from, to]);
    deposits += r.deposits;
    credited += r.credited;
    await advanceCursor(opts.db, name, to);
    from = to + 1n;
    // One crowded stretch must not slow down the rest.
    chunk = chunk * 2n < maxChunk ? chunk * 2n : maxChunk;
  }

  const priced = await priceUnpricedDeposits(opts);
  const scanned = from > first;
  return {
    fromBlock: scanned ? first : null,
    toBlock: scanned ? from - 1n : null,
    deposits,
    credited,
    priced,
  };
}

/** Provider errors that mean "ask for a smaller range". */
export function isRangeError(err: unknown): boolean {
  const text =
    err instanceof Error ? `${err.message} ${(err as { details?: string }).details ?? ""}` : String(err);
  // Rate limiting is not a range problem: shrinking the range would only add requests.
  if (/rate.?limit|too many requests|\b429\b/i.test(text)) return false;
  return /block range|range (is )?too (large|wide|big)|query returned more than|too many (results|logs|blocks)|limit exceeded|exceeds? (the )?(max|limit)|response size|timeout|timed out/i.test(
    text,
  );
}
