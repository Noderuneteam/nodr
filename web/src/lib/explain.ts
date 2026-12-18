import type { Request, TypedData } from "./detect";
import type { Action, AssetChange, CheckResult, Finding, Verdict } from "./api";

export type Mark = "block" | "warn" | "allow" | null;

/** One line of the request, the way it was written, and what it means. */
export interface Line {
  /** Leading characters that carry no meaning (zero padding), shown faded. */
  pad: string;
  text: string;
  mark: Mark;
  /** Field name, for typed signatures. */
  field?: string;
  note?: string;
}

const MAX_LINES = 7;
const TOKENS: Record<string, { symbol: string; decimals: number }> = {
  "0x5fc5360d0400a0fd4f2af552add042d716f1d168": { symbol: "USDG", decimals: 6 },
  "0x0bd7d308f8e1639fab988df18a8011f41eacad73": { symbol: "WETH", decimals: 18 },
  native: { symbol: "ETH", decimals: 18 },
};

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const shortenAddresses = (s: string) =>
  s.replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, (a) => TOKENS[a.toLowerCase()]?.symbol ?? short(a));

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
const tokenOf = (address: unknown) => TOKENS[str(address).toLowerCase()];
const tokenName = (address: unknown) => tokenOf(address)?.symbol ?? `the token ${short(str(address))}`;

function decimal(units: bigint, decimals: number): string {
  const s = units.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+$)/g, ",");
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return frac ? `${whole}.${frac}` : whole;
}

function amountOf(address: unknown, units: unknown): string {
  const t = tokenOf(address);
  if (!/^\d+$/.test(str(units))) return "an unknown amount";
  const n = BigInt(str(units));
  return t ? `${decimal(n, t.decimals)} ${t.symbol}` : `${n} units of ${tokenName(address)}`;
}

/** One sentence per thing the request would allow. */
export function describe(a: Action): string {
  switch (a.kind) {
    case "native_transfer":
      return `Sends ${amountOf("native", a["value"])} to ${short(str(a["to"]))}`;
    case "token_transfer":
      return `Sends ${amountOf(a["token"], a["amount"])} to ${short(str(a["to"]))}`;
    case "token_transfer_from":
      return `Moves ${amountOf(a["token"], a["amount"])} from ${short(str(a["from"]))} to ${short(str(a["to"]))}`;
    case "token_approve":
    case "permit2_approve":
    case "erc2612_permit":
      return `Lets someone else move your ${tokenName(a["token"])}`;
    case "approval_for_all":
      return a["approved"]
        ? "Lets someone else move every item in this collection"
        : "Takes back an earlier permission";
    case "permit2_allowance":
    case "permit2_transfer":
      return "Lets someone else move your tokens through Permit2, with this signature alone";
    case "eip3009_transfer":
      return `Sends ${amountOf(a["token"], a["value"])} to ${short(str(a["to"]))} as soon as anyone submits the signature`;
    case "seaport_order":
      return "Lists your items for sale";
    case "eip7702_delegation":
      return "Puts another contract’s code in charge of your wallet";
    default:
      return "Calls a contract";
  }
}

export function describeChange(c: AssetChange): string | null {
  const out = c.delta.startsWith("-");
  const units = c.delta.replace("-", "");
  if (units === "0") return null;
  const key = c.asset === "native" ? "native" : c.token;
  return `${out ? "You send" : "You get"} ${amountOf(key, units)}`;
}

export const markFor = (v: Verdict): Mark => (v === "BLOCK" ? "block" : v === "WARN" ? "warn" : "allow");

const PERMISSION = new Set([
  "APPROVAL_TO_EOA",
  "APPROVAL_TO_DELEGATED_EOA",
  "EIP7702_DELEGATION",
  "LISTED_THREAT",
  "LOOKALIKE_ADDRESS",
]);

function markAddress(address: string, findings: Finding[]): Mark {
  const hits = findings.filter(
    (f) =>
      PERMISSION.has(f.code) &&
      Object.entries(f.evidence ?? {}).some(([k, v]) => k !== "token" && v.toLowerCase() === address),
  );
  if (hits.some((f) => f.severity === "block")) return "block";
  return hits.length ? "warn" : null;
}

/** Where each address and amount in the decoded actions points. */
function roles(actions: Action[], findings: Finding[]) {
  const addresses = new Map<string, { note: string; mark: Mark }>();
  const amounts = new Map<string, { note: string; mark: Mark }>();
  const toWallet = findings.some((f) => f.code === "APPROVAL_TO_EOA");
  const see = (v: unknown, note: string) => {
    const key = str(v).toLowerCase();
    if (/^0x[0-9a-f]{40}$/.test(key) && !addresses.has(key))
      addresses.set(key, { note, mark: markAddress(key, findings) });
  };
  const measure = (v: unknown, unlimited: unknown, token: unknown) => {
    const key = str(v);
    if (!key || amounts.has(key)) return;
    if (unlimited)
      amounts.set(key, {
        note: "How much? No limit. Everything you hold now and everything you add later.",
        mark: "warn",
      });
    else amounts.set(key, { note: `How much? ${amountOf(token, v)}.`, mark: null });
  };
  for (const a of actions) {
    const who = toWallet ? "Who? A personal wallet, not an app." : "Who gets that right.";
    see(a["spender"], who);
    see(a["operator"], who);
    see(a["delegate"], "Whose code would run your wallet.");
    see(a["to"], "Who receives it.");
    measure(a["amount"] ?? a["value"], a["unlimited"], a["token"]);
    for (const d of [...((a["details"] as Action[]) ?? []), ...((a["permitted"] as Action[]) ?? [])]) {
      see(d["token"], `Which token? ${tokenOf(d["token"])?.symbol ?? "Not one Noderune knows by name"}.`);
      measure(d["amount"], d["unlimited"], d["token"]);
    }
    see(a["token"], `Which token? ${tokenOf(a["token"])?.symbol ?? "Not one Noderune knows by name"}.`);
  }
  return { addresses, amounts };
}

function calldataLines(data: string, r: CheckResult): Line[] {
  const { addresses, amounts } = roles(r.actions ?? [], r.findings);
  const first = r.actions?.[0];
  const lines: Line[] = [
    {
      pad: "",
      text: data.slice(0, 10),
      mark: null,
      note: first ? `${describe(first)}.` : "Calls a contract.",
    },
  ];
  const words = data.slice(10).match(/.{1,64}/g) ?? [];
  for (const word of words.slice(0, MAX_LINES - 1)) {
    const low = word.toLowerCase();
    const isWord = /^[0-9a-f]{64}$/.test(low);
    const who = low.startsWith("0".repeat(24)) ? addresses.get(`0x${low.slice(24)}`) : undefined;
    if (who) {
      lines.push({ pad: word.slice(0, 24), text: word.slice(24), ...who });
      continue;
    }
    // A word of nothing but zeros keeps one, or its line would look empty.
    const digits = low.replace(/^0+(?=.)/, "");
    const amount = isWord ? amounts.get(BigInt(`0x${low}`).toString()) : undefined;
    lines.push({
      pad: word.slice(0, word.length - digits.length),
      text: word.slice(word.length - digits.length),
      mark: amount?.mark ?? null,
      ...(amount ? { note: amount.note } : {}),
    });
  }
  if (words.length > MAX_LINES - 1)
    lines.push({
      pad: "",
      text: "",
      mark: null,
      note: `${words.length - MAX_LINES + 1} more lines were checked and are not shown.`,
    });
  return lines;
}

function leaves(value: unknown, name: string, out: { field: string; value: string }[]) {
  if (out.length > 60) return;
  if (Array.isArray(value)) value.forEach((v) => leaves(v, name, out));
  else if (typeof value === "object" && value !== null)
    for (const [k, v] of Object.entries(value)) leaves(v, k, out);
  else out.push({ field: name, value: String(value) });
}

function typedLines(td: TypedData, r: CheckResult): Line[] {
  const { addresses, amounts } = roles(r.actions ?? [], r.findings);
  const longLived = r.findings.some((f) => f.code === "LONG_LIVED_PERMIT");
  const all: { field: string; value: string }[] = [];
  leaves(td.message, "", all);
  const first = r.actions?.[0];
  const lines: Line[] = [
    {
      pad: "",
      text: td.primaryType.slice(0, 64),
      mark: null,
      note: first ? `${describe(first)}.` : "Noderune does not know this kind of signature.",
    },
  ];
  const rest: Line[] = [];
  for (const { field, value } of all) {
    const hit = addresses.get(value.toLowerCase()) ?? amounts.get(value);
    if (hit) lines.push({ pad: "", text: value, field, ...hit });
    else if (field === "expiration" && /^\d+$/.test(value)) {
      const years = (Number(value) - Date.now() / 1000) / 31_557_600;
      const until =
        years > 100
          ? "Until when? Practically forever."
          : `Until when? ${new Date(Number(value) * 1000).toISOString().slice(0, 10)}.`;
      lines.push({ pad: "", text: value, field, mark: longLived ? "warn" : null, note: until });
    } else rest.push({ pad: "", text: value.slice(0, 200), field, mark: null });
  }
  return [...lines, ...rest].slice(0, MAX_LINES);
}

/** The request as it was written, marked up with what the check found. */
export function explain(request: Request, r: CheckResult): Line[] {
  switch (request.kind) {
    case "address": {
      const kind = r.info?.kind;
      const what =
        kind === "contract"
          ? "This is a contract."
          : kind === "delegated"
            ? "This is a wallet that runs another contract’s code."
            : kind === "eoa"
              ? "This is a personal wallet."
              : undefined;
      return [{ pad: "", text: request.address, mark: markFor(r.verdict), ...(what ? { note: what } : {}) }];
    }
    case "domain":
      return [{ pad: "", text: r.host ?? request.url, mark: markFor(r.verdict) }];
    case "typed":
      return typedLines(request.typedData, r);
    case "tx": {
      const { data, to, value } = request.tx;
      if (data && data.length >= 10) return calldataLines(data, r);
      const send = r.actions?.find((a) => a.kind === "native_transfer");
      const line: Line = {
        pad: "",
        text: to ?? "new contract",
        mark: to ? markAddress(to.toLowerCase(), r.findings) : null,
        note: send ? `${describe(send)}.` : "Sends nothing and calls nothing.",
      };
      return value && !send ? [line, { pad: "", text: value, field: "value", mark: null }] : [line];
    }
  }
}

const isPlace = (kind: Request["kind"]) => kind === "address" || kind === "domain";

/** What to do about it, in the same words every time. */
export function advice(kind: Request["kind"], v: Verdict): string {
  if (v === "BLOCK") return isPlace(kind) ? "Stay away from this one." : "Don’t sign this.";
  if (v === "WARN") return isPlace(kind) ? "Look twice before you trust it." : "Read this before you sign.";
  return isPlace(kind) ? "Nothing known against it." : "Nothing wrong found.";
}
