import { keccak256, stringToHex } from "viem";

/** The last score per wallet, kept in this browser alone. The wallet itself is not written down. */
export interface Score {
  at: number;
  score: number;
  points: Record<string, number>;
}
export interface Change {
  since: number;
  before: number;
  gone: string[];
  added: string[];
}

export const SIGNALS: Record<string, string> = {
  LINKED_OWN_WALLETS: "Transfers between your own wallets",
  FUNDED_BY_IDENTIFIED: "First funded by a service that knows you",
  USES_IDENTIFIED_SERVICE: "Money moved to or from such a service",
  PASS_THROUGH_AMOUNTS: "The exact amount goes in and out within a day",
  TIMEZONE_PATTERN: "Most activity in the same eight hours",
  HEAVY_REUSE: "One address for everything",
  FIRST_FUNDER_PUBLIC: "A first funder anyone can follow",
};
const KEY = "footprints";
const MAX = 10;

/** Only reports about the same wallets, read equally far, can be compared. */
export const reportKey = (wallet: string, others: string[], coverage: Record<string, boolean>): string => {
  const own = [...new Set(others.map((o) => o.toLowerCase()))].sort();
  const read = Object.keys(coverage)
    .sort()
    .map((k) => `${k}:${coverage[k]}`);
  return keccak256(stringToHex(["footprint", wallet.toLowerCase(), ...own, ...read].join(" "))).slice(2, 34);
};

export function toScore(
  r: { score: number; findings: { code: string; points: number }[] },
  at = Date.now(),
): Score {
  const points: Record<string, number> = {};
  for (const f of r.findings) if (f.points > 0) points[f.code] = (points[f.code] ?? 0) + f.points;
  return { at, score: r.score, points };
}

export const compare = (before: Score, now: Score): Change => ({
  since: before.at,
  before: before.score,
  gone: Object.keys(before.points).filter((c) => !(c in now.points)),
  added: Object.keys(now.points).filter((c) => !(c in before.points)),
});

const isScore = (v: unknown): v is Score => {
  const s = v as Score | null;
  return (
    typeof s === "object" &&
    s !== null &&
    typeof s.at === "number" &&
    typeof s.score === "number" &&
    typeof s.points === "object" &&
    s.points !== null
  );
};

function readAll(): Record<string, Score> {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (typeof all !== "object" || all === null) return {};
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, Score] => isScore(e[1])));
  } catch {
    return {};
  }
}

/** Keeps this score, and says what changed since the one before it. */
export function keepScore(key: string, now: Score): Change | null {
  const all = readAll();
  const before = all[key];
  all[key] = now;
  const newest = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(newest)));
  } catch {
    // Private windows may refuse storage. Then there is nothing to compare with next time.
  }
  return before ? compare(before, now) : null;
}

export function forgetScores(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}
