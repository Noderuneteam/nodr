import type { CheckResult, Verdict } from "./api";
import type { Request } from "./detect";
import { short } from "./explain";

/** One check of this visitor. The list lives in this browser and is never sent anywhere. */
export interface SavedCheck {
  at: number;
  label: string;
  verdict: Verdict;
  paste: string;
  wallet: string;
}

const KEY = "checks";
const MAX = 20;
const MAX_PASTE = 8_000;

const isSaved = (v: unknown): v is SavedCheck => {
  const c = v as SavedCheck | null;
  return (
    typeof c === "object" &&
    c !== null &&
    typeof c.at === "number" &&
    typeof c.label === "string" &&
    typeof c.paste === "string" &&
    typeof c.wallet === "string" &&
    ["ALLOW", "WARN", "BLOCK"].includes(c.verdict)
  );
};

export function savedChecks(): SavedCheck[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(list) ? list.filter(isSaved).slice(0, MAX) : [];
  } catch {
    return [];
  }
}

function store(list: SavedCheck[]): void {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
  } catch {
    // Private windows may refuse storage. Then there is no list.
  }
  dispatchEvent(new Event("checkschange"));
}

export const forgetChecks = () => store([]);

function label(r: Request, result: CheckResult): string {
  switch (r.kind) {
    case "address":
      return `Address ${short(r.address)}`;
    case "domain":
      return result.host ?? r.url.slice(0, 80);
    case "tx":
      return r.tx.to ? `Transaction to ${short(r.tx.to)}` : "Transaction that creates a contract";
    case "typed":
      return `Signature: ${r.typedData.primaryType.slice(0, 60)}`;
  }
}

/** The newest first; the same request again moves up. Very long requests are left out. */
export function saveCheck(request: Request, result: CheckResult, paste: string, from: string): void {
  if (paste.length > MAX_PASTE) return;
  const wallet = request.kind === "tx" || request.kind === "typed" ? from : "";
  const now: SavedCheck = {
    at: Date.now(),
    label: label(request, result),
    verdict: result.verdict,
    paste,
    wallet,
  };
  store([now, ...savedChecks().filter((c) => c.paste !== paste || c.wallet !== wallet)].slice(0, MAX));
}

export interface CheckThis {
  paste: string;
  wallet: string;
}
/** Runs a check in the form at the top of the page, as if it had been pasted there. */
export const checkAgain = (detail: CheckThis) => dispatchEvent(new CustomEvent("checkthis", { detail }));

export function ago(then: number, now = Date.now()): string {
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? "an hour ago" : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}
