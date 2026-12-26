import { fromUnits } from "./money";

/** One permission, as the API tells it (apps/api/src/permissions.ts). */
export interface Permission {
  token: string;
  symbol: string | null;
  decimals: number | null;
  imitates: boolean;
  balance: string;
  allowance: string | null;
  atRisk: string;
  spender: string;
  spenderKind: "contract" | "wallet" | "delegated";
  spenderName: string | null;
  spenderSeen: number;
  listed: string | null;
  level: "danger" | "open" | "limited";
}
export interface Report {
  address: string;
  permissions: Permission[];
  tokensRead: number;
  tokensLeftOut: number;
  tokensUnread: number;
  tokensHeld: number;
  since: number | null;
  complete: boolean;
}

export const keyOf = (p: Permission) => `${p.token}:${p.spender}`.toLowerCase();

const group = (v: string) => v.replace(/^\d+/, (n) => n.replace(/\B(?=(\d{3})+$)/g, ","));

/** "20 USDG". Small remainders are cut, never rounded up; nothing real is shown as 0. */
export function amount(units: string, p: Pick<Permission, "symbol" | "decimals">): string {
  const name = p.symbol ?? "of this token";
  if (p.decimals === null) return `some ${name}`;
  const raw = BigInt(units);
  const text = p.decimals === 0 ? raw.toString() : fromUnits(raw, p.decimals, 4);
  return raw > 0n && text === "0" ? `less than 0.0001 ${name}` : `${group(text)} ${name}`;
}

/** What it allows, in one line. */
export function headline(p: Permission): string {
  const name = p.symbol ?? "a token we can’t name";
  if (p.allowance === null) return p.symbol ? `All your ${name}` : `All you hold of ${name}`;
  return `Up to ${amount(p.allowance, p)}`;
}

/** Why it matters, most important first. */
export function reasons(p: Permission): string[] {
  const out: string[] = [];
  if (p.listed !== null)
    out.push("The address that may take it is on the threat list. Take this back first.");
  if (p.spenderKind === "wallet")
    out.push("It was given to an ordinary wallet, not to an app. Apps don’t need that.");
  if (p.spenderKind === "delegated")
    out.push("It was given to a personal wallet that runs an app’s code. Few honest apps ask for that.");
  if (p.imitates)
    out.push(
      `It calls itself ${p.symbol}, but it isn’t the real one. Leave it alone: there is nothing to save.`,
    );
  else if (p.atRisk === "0") out.push("You hold none right now. It counts again as soon as you do.");
  else if (p.allowance === null)
    out.push(`That is ${amount(p.atRisk, p)} today, and whatever you add later.`);
  else out.push(`That is ${amount(p.atRisk, p)} of what you hold today.`);
  if (p.spenderName === "Permit2")
    out.push(
      "Permit2 is a shared contract that many apps use. It can hold permissions of its own, which don’t show here.",
    );
  return out;
}
