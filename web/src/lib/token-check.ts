import { short } from "./explain";

export interface TokenReport {
  address: string;
  symbol: string | null;
  known: boolean;
  verdict: "ALLOW" | "WARN" | "BLOCK";
  findings: { code: string; severity: "info" | "warn" | "block"; message: string }[];
  market: { name: string; address: string; ownCode: boolean | null } | null;
  sale: {
    canSell: boolean;
    lostOnBuy: number;
    lostOnSale: number;
    holdersTried: number;
    holdersCanSell: number;
  } | null;
  trade: { canSell: boolean; lost: number } | null;
  lastSale: number | null;
  recentRead: boolean;
  owner: string | null;
  powers: string[];
  codeCanChange: boolean;
}

export const WORD = { ALLOW: "No trap found", WARN: "Be careful", BLOCK: "Don’t buy it" } as const;

const percent = (bps: number) => `${(bps / 100).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;

/** "3 minutes ago". Whole steps only, since the exact second says nothing more. */
export function ago(seconds: number, now = Date.now() / 1000): string {
  const passed = Math.max(0, now - seconds);
  for (const [size, name] of [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
  ] as const) {
    const n = Math.floor(passed / size);
    if (n > 0) return `${n} ${name}${n === 1 ? "" : "s"} ago`;
  }
  return "Less than a minute ago";
}

/** The answers people look for, always in the same order, also when there is nothing to worry about. */
export function facts(r: TokenReport, now?: number): { ask: string; answer: string }[] {
  const s = r.sale;
  const holders =
    s && s.holdersTried > 0
      ? ` ${s.holdersCanSell === s.holdersTried ? "So could" : `Of ${s.holdersTried} recent holders,`} ${s.holdersCanSell} ${s.holdersCanSell === s.holdersTried ? `recent ${s.holdersTried === 1 ? "holder" : "holders"}` : "could"}.`
      : "";
  const cost = s
    ? [
        s.lostOnBuy > 0 && `${percent(s.lostOnBuy)} when you buy`,
        s.canSell && s.lostOnSale > 0 && `up to ${percent(s.lostOnSale)} when you sell`,
      ].filter(Boolean)
    : [];
  const rules = [
    r.codeCanChange && "Its code can be swapped for other code.",
    r.powers.length > 0 &&
      (r.owner
        ? `Its owner, ${short(r.owner)}, can change them.`
        : r.findings.some((f) => f.code === "POWERS_UNUSED")
          ? "Nobody any more: the owner gave up control."
          : "Someone can, and we could not see who."),
  ].filter(Boolean);
  return [
    {
      ask: "Can you sell it?",
      answer:
        r.trade?.canSell === false
          ? "No. In our test a new wallet bought it in its market and could not sell it back."
          : !s
            ? "We could not test it."
            : s.canSell
              ? `Yes, right now. In our test a new wallet bought it and sold it again an hour later.${holders}`
              : `No. In our test a new wallet bought it and could not sell it.${holders}`,
    },
    {
      ask: "What does the token itself take?",
      answer: !s
        ? "We could not test it."
        : cost.length
          ? `${cost.join(", ")}. The market’s own fee comes on top.`
          : "Nothing. The market’s own fee comes on top.",
    },
    ...(r.trade?.canSell
      ? [
          {
            ask: "What does it cost to buy and sell it?",
            answer: `${percent(r.trade.lost)} for both together in our test, with all fees, for a trade of a few dollars.`,
          },
        ]
      : []),
    {
      ask: "When was it last sold for real?",
      answer:
        r.lastSale !== null
          ? `${ago(r.lastSale, now)}.`
          : !r.market
            ? "We found no market to look at."
            : r.recentRead
              ? "We saw no sale among its newest transfers."
              : "We could not read its newest transfers just now.",
    },
    {
      ask: "Who can change the rules later?",
      answer: rules.length ? rules.join(" ") : "Nobody, as far as its code shows.",
    },
    {
      ask: "Where did we test it?",
      answer: !r.market
        ? "We found no Uniswap market for it."
        : `On its largest ${r.market.name} market.${r.market.ownCode ? ` The market runs code of its own, which can take a fee or refuse a trade. ${r.trade ? "Our test went through it." : "We could not test that code."}` : ""}`,
    },
  ];
}
