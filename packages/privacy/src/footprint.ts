import { getAddress, type Address, type Hex } from "viem";

/**
 * Footprint score: how easily a wallet can be tied to a person or to the owner's other
 * wallets, from public data only. Deterministic rules; every point comes with the evidence
 * and a fix. It measures exposure, not wrongdoing.
 */

export interface TransferEvent {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
  blockNumber: bigint;
  logIndex: number;
  txHash: Hex;
  /** Unix seconds, when the source knows it. */
  timestamp?: number;
}

export type LabelKind = "exchange" | "robinhood" | "bridge" | "service";

export interface AddressLabel {
  kind: LabelKind;
  name: string;
}

export interface Coverage {
  /** Token contracts whose transfers were read. */
  tokens: Address[];
  fromBlock: bigint;
  toBlock: bigint;
  /** False when the event cap was hit or a window could not be read. */
  complete: boolean;
  /** Plain ETH transfers are not in logs; this source cannot see them. */
  nativeTransfers: boolean;
}

export type FootprintCode =
  | "LINKED_OWN_WALLETS"
  | "FUNDED_BY_IDENTIFIED"
  | "FIRST_FUNDER_PUBLIC"
  | "USES_IDENTIFIED_SERVICE"
  | "PASS_THROUGH_AMOUNTS"
  | "TIMEZONE_PATTERN"
  | "HEAVY_REUSE";

export interface FootprintFinding {
  code: FootprintCode;
  points: number;
  message: string;
  advice: string;
  evidence: Record<string, unknown>;
}

export interface FootprintInput {
  address: Address;
  /** Other wallets the user says are theirs. Used only for this computation. */
  ownWallets: Address[];
  events: TransferEvent[];
  /** Transactions sent from the address (its nonce). */
  sentCount: number;
  labels: Map<Address, AddressLabel>;
  coverage: Coverage;
}

export interface FootprintResult {
  address: Address;
  /** 0 = hard to trace from this data, 100 = trivially tied together. */
  score: number;
  level: "low" | "medium" | "high";
  findings: FootprintFinding[];
  coverage: Coverage;
  stats: { transfers: number; counterparties: number; sent: number };
}

const MAX_POINTS: Record<FootprintCode, number> = {
  LINKED_OWN_WALLETS: 35,
  FUNDED_BY_IDENTIFIED: 30,
  FIRST_FUNDER_PUBLIC: 5,
  USES_IDENTIFIED_SERVICE: 15,
  PASS_THROUGH_AMOUNTS: 10,
  TIMEZONE_PATTERN: 10,
  HEAVY_REUSE: 10,
};

/** Hours of the day that hold most activity, as a window length. 8 h ~ one person's waking day. */
const TZ_WINDOW_HOURS = 8;
const TZ_MIN_EVENTS = 12;
const TZ_SHARE = 0.8;
/** Out-amount equal to an in-amount this soon after is a pass-through anyone can match. */
const PASS_THROUGH_SECONDS = 24 * 3600;
const PASS_THROUGH_BLOCKS = 900_000n; // ~1 day at ~0.1 s blocks, used when timestamps are missing
const REUSE_SENT = 200;
const REUSE_COUNTERPARTIES = 50;

/** Chain order. */
export const chainOrder = (a: TransferEvent, b: TransferEvent) =>
  a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1;

export function scoreFootprint(input: FootprintInput): FootprintResult {
  const me = getAddress(input.address);
  const own = new Set(input.ownWallets.map((a) => getAddress(a)).filter((a) => a !== me));
  const events = input.events
    .map((e) => ({ ...e, token: getAddress(e.token), from: getAddress(e.from), to: getAddress(e.to) }))
    .sort(chainOrder);
  const labels = new Map([...input.labels].map(([a, label]) => [getAddress(a), label]));
  const inbound = events.filter((e) => e.to === me && e.from !== me);
  const outbound = events.filter((e) => e.from === me && e.to !== me);
  const counterparties = new Set<Address>();
  for (const e of events) counterparties.add(e.from === me ? e.to : e.from);
  counterparties.delete(me);

  const findings: FootprintFinding[] = [];
  const add = (
    code: FootprintCode,
    points: number,
    message: string,
    advice: string,
    evidence: Record<string, unknown>,
  ) => findings.push({ code, points: Math.min(points, MAX_POINTS[code]), message, advice, evidence });

  // 1. Direct transfers between wallets the user keeps apart.
  const linked = [...own].filter((w) => counterparties.has(w));
  if (linked.length > 0) {
    const txs = events
      .filter((e) => linked.includes(e.from) || linked.includes(e.to))
      .slice(0, 5)
      .map((e) => e.txHash);
    add(
      "LINKED_OWN_WALLETS",
      20 + 10 * (linked.length - 1),
      `This wallet sent to or received from ${linked.length} of your other wallets. Anyone can see they belong together.`,
      "Move funds between your wallets through a stealth address instead of a direct transfer.",
      { wallets: linked, txs },
    );
  }

  // 2. Who paid for this wallet first.
  const first = inbound[0];
  if (first) {
    const label = labels.get(first.from);
    if (label && (label.kind === "exchange" || label.kind === "robinhood")) {
      add(
        "FUNDED_BY_IDENTIFIED",
        30,
        `This wallet was first funded by ${label.name}, which knows who you are. Your identity is one lookup away.`,
        "Keep the exchange-funded wallet for deposits only; receive into a fresh stealth address for everything else.",
        { from: first.from, label: label.name, tx: first.txHash },
      );
    } else {
      add(
        "FIRST_FUNDER_PUBLIC",
        5,
        `The first deposit came from ${first.from}. Following that link is the first thing a tracker does.`,
        "If that wallet is known to be yours, treat both as one identity.",
        { from: first.from, tx: first.txHash, ...(label ? { label: label.name } : {}) },
      );
    }
  }

  // 3. Later deposits to or withdrawals from services that know their users.
  const identified = [...counterparties].filter((c) => {
    const k = labels.get(c)?.kind;
    return (k === "exchange" || k === "robinhood") && c !== first?.from;
  });
  if (identified.length > 0) {
    add(
      "USES_IDENTIFIED_SERVICE",
      15,
      `This wallet moved funds with ${identified.length} service(s) that verify identity (${identified.map((c) => labels.get(c)!.name).join(", ")}).`,
      "Use a separate wallet for exchange deposits and withdrawals.",
      { services: identified.map((c) => ({ address: c, name: labels.get(c)!.name })) },
    );
  }

  // 4. Same amount in, then out, soon after: links the sender and the receiver.
  // Each deposit explains one payment at most, the oldest first.
  const deposits = new Map<string, TransferEvent[]>();
  for (const i of inbound) {
    if (i.value === 0n) continue;
    const key = `${i.token}:${i.value}`;
    const same = deposits.get(key);
    if (same) same.push(i);
    else deposits.set(key, [i]);
  }
  const soonAfter = (i: TransferEvent, o: TransferEvent) =>
    i.timestamp !== undefined && o.timestamp !== undefined
      ? o.timestamp - i.timestamp <= PASS_THROUGH_SECONDS
      : o.blockNumber - i.blockNumber <= PASS_THROUGH_BLOCKS;
  const passes: { in: Hex; out: Hex }[] = [];
  for (const o of outbound) {
    const waiting = deposits.get(`${o.token}:${o.value}`);
    // Payments come in chain order too, so a deposit too old for this one is too old for the rest.
    while (waiting?.[0] && chainOrder(waiting[0], o) < 0 && !soonAfter(waiting[0], o)) waiting.shift();
    const match = waiting?.[0];
    if (!match || chainOrder(match, o) > 0) continue;
    passes.push({ in: match.txHash, out: o.txHash });
    waiting!.shift();
  }
  if (passes.length > 0) {
    add(
      "PASS_THROUGH_AMOUNTS",
      5 + 5 * Math.min(passes.length - 1, 1),
      `${passes.length} time(s) the exact amount that came in went out again within a day. That ties the sender to the receiver.`,
      "Do not forward exact amounts; split or wait, or deliver to a stealth address.",
      { pairs: passes.slice(0, 5) },
    );
  }

  // 5. Activity bunched in the same hours of the day reveals a time zone.
  // Only what this wallet sent counts, once per transaction: others choose when they pay you, and one
  // swap logs several transfers.
  const sentAt = new Map<Hex, number>();
  for (const e of outbound) if (e.timestamp !== undefined) sentAt.set(e.txHash, e.timestamp);
  const hours = [...sentAt.values()].map((t) => Math.floor((t % 86_400) / 3600));
  if (hours.length >= TZ_MIN_EVENTS) {
    let best = 0;
    let bestStart = 0;
    for (let start = 0; start < 24; start++) {
      let n = 0;
      for (const h of hours) if ((h - start + 24) % 24 < TZ_WINDOW_HOURS) n++;
      if (n > best) [best, bestStart] = [n, start];
    }
    if (best / hours.length >= TZ_SHARE) {
      add(
        "TIMEZONE_PATTERN",
        10,
        `${Math.round((100 * best) / hours.length)}% of what this wallet sends goes out between ${bestStart}:00 and ${(bestStart + TZ_WINDOW_HOURS) % 24}:00 UTC, which hints at your time zone.`,
        "Schedule or batch transactions at varied times if your location matters.",
        { windowStartUtc: bestStart, share: best / hours.length, sample: hours.length },
      );
    }
  }

  // 6. One address for everything.
  if (input.sentCount >= REUSE_SENT || counterparties.size >= REUSE_COUNTERPARTIES) {
    add(
      "HEAVY_REUSE",
      10,
      `This one address has ${input.sentCount} sent transactions and ${counterparties.size} counterparties, so everything you do is linked.`,
      "Split activity across wallets: one for trading, one for apps, one for holding.",
      { sent: input.sentCount, counterparties: counterparties.size },
    );
  }

  const score = Math.min(
    100,
    findings.reduce((s, f) => s + f.points, 0),
  );
  return {
    address: me,
    score,
    level: score < 25 ? "low" : score < 55 ? "medium" : "high",
    findings,
    coverage: input.coverage,
    stats: { transfers: events.length, counterparties: counterparties.size, sent: input.sentCount },
  };
}
