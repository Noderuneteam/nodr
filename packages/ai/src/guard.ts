import { english } from "viem/accounts";

/**
 * Secret and personal-data guard. Runs on every text before it can reach any AI model.
 * Secrets block the request outright; personal data is replaced by placeholders that are
 * mapped back only in the answer returned to the same user.
 */

export type SecretKind = "seed_phrase" | "private_key" | "keystore" | "extended_key";
export type PiiKind = "nik" | "npwp" | "phone" | "email" | "card" | "hash";

export interface SecretHit {
  kind: SecretKind;
  start: number;
  end: number;
}

const WORDS = new Set(english);
/** Shortest BIP-39 phrase. Fewer consecutive words could be normal English. */
const MIN_SEED_WORDS = 12;

/**
 * Find wallet secrets. Deliberately broad: a partial or mistyped seed phrase is still a secret,
 * so any run of 12+ BIP-39 words counts, checksum or not.
 */
export function findSecrets(t: string): SecretHit[] {
  const hits: SecretHit[] = [];

  // Seed phrases: runs of BIP-39 words separated by whitespace, commas, numbering ("1. word").
  const word = /[a-zA-Z]+/g;
  let run: { start: number; end: number; count: number } | null = null;
  let lastEnd = 0;
  for (let m = word.exec(t); m; m = word.exec(t)) {
    const gapOk = run !== null && /^[\s,.;:\-\d)(\]["']*$/.test(t.slice(lastEnd, m.index));
    const isWord = WORDS.has(m[0].toLowerCase());
    if (isWord && run && gapOk) {
      run.end = m.index + m[0].length;
      run.count++;
    } else {
      if (run && run.count >= MIN_SEED_WORDS)
        hits.push({ kind: "seed_phrase", start: run.start, end: run.end });
      run = isWord ? { start: m.index, end: m.index + m[0].length, count: 1 } : null;
    }
    lastEnd = m.index + m[0].length;
  }
  if (run && run.count >= MIN_SEED_WORDS) hits.push({ kind: "seed_phrase", start: run.start, end: run.end });

  // Raw 32-byte hex without 0x: how wallets export private keys. (0x-prefixed 32-byte hex is
  // usually a transaction hash; it is redacted as personal data instead, so it never reaches
  // a model either.)
  for (const m of t.matchAll(/(?<![0-9a-fA-Fx])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g)) {
    hits.push({ kind: "private_key", start: m.index!, end: m.index! + m[0].length });
  }
  // 0x-prefixed 32-byte hex right after a word like "key" or "private": someone pasting their key.
  for (const m of t.matchAll(
    /\b(?:private|priv|secret|key|pk|kunci|rahasia)\b[^0-9a-zA-Z\n]{0,3}(?:\w+[^0-9a-zA-Z\n]{1,3}){0,3}(0x[0-9a-fA-F]{64})(?![0-9a-fA-F])/gi,
  )) {
    const start = m.index! + m[0].length - m[1]!.length;
    hits.push({ kind: "private_key", start, end: start + m[1]!.length });
  }
  // Encrypted keystore JSON (Web3 secret storage).
  if (/"ciphertext"\s*:/.test(t) && /"(kdf|cipher)"\s*:/.test(t))
    hits.push({ kind: "keystore", start: 0, end: t.length });
  // BIP-32 extended private keys.
  for (const m of t.matchAll(/\b[xyzt]prv[1-9A-HJ-NP-Za-km-z]{100,112}\b/g)) {
    hits.push({ kind: "extended_key", start: m.index!, end: m.index! + m[0].length });
  }
  return hits;
}

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};

/**
 * Payment cards inside a run of digit groups. The number is often followed by an expiry date or a
 * security code, so the run as a whole does not pass the check; each stretch of whole groups is tried.
 */
function swapCards(run: string, swap: (card: string) => string): string {
  const groups = [...run.matchAll(/\d+/g)].map((g) => ({ start: g.index, end: g.index + g[0].length }));
  let out = "";
  let done = 0;
  for (let i = 0; i < groups.length; i++) {
    let last = -1;
    let digits = "";
    for (let j = i; j < groups.length; j++) {
      digits += run.slice(groups[j]!.start, groups[j]!.end);
      if (digits.length > 19) break;
      // An unbroken 16 digits is left to the ID rule below, which replaces it as well.
      if (digits.length >= 13 && /^[2-6]/.test(digits) && luhn(digits) && !(j === i && digits.length === 16))
        last = j;
    }
    if (last < 0) continue;
    out += run.slice(done, groups[i]!.start) + swap(run.slice(groups[i]!.start, groups[last]!.end));
    done = groups[last]!.end;
    i = last;
  }
  return out + run.slice(done);
}

const PII: { kind: PiiKind; re: RegExp; within?: typeof swapCards }[] = [
  { kind: "email", re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  // 0x + 32 bytes: transaction hashes and anything that may be a key.
  { kind: "hash", re: /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g },
  // NPWP: 15 digits, usually written 12.345.678.9-012.345 (16 digits since 2024 = NIK).
  { kind: "npwp", re: /\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}\b/g },
  // Payment cards: 13-19 digits, optionally grouped, passing the Luhn check.
  { kind: "card", re: /\b\d(?:[ -]?\d){12,}\b/g, within: swapCards },
  // NIK / KK: 16 digits starting with a province code (11-94), also written in groups of four.
  { kind: "nik", re: /\b(?:1[1-9]|[2-8]\d|9[1-4])\d{2}([ -]?)\d{4}\1\d{4}\1\d{4}\b/g },
  // Indonesian phone numbers: +62 / 62 / 08 prefixes.
  { kind: "phone", re: /(?<![\d+])(?:\+?62[ -]?|0)8\d{1,2}[ -]?\d{3,4}[ -]?\d{3,5}\b/g },
];

export interface Redaction {
  text: string;
  /** placeholder -> original, so the answer can be shown with the user's own values. */
  placeholders: Map<string, string>;
  counts: Partial<Record<PiiKind, number>>;
}

/** Longest text sent to a model; the rest is cut off. */
const MAX_TEXT = 20_000;

/** Replace personal data with stable placeholders like [EMAIL_1]. The same value gets the same placeholder. */
export function redactPii(text: string): Redaction {
  let out = text.slice(0, MAX_TEXT);
  const placeholders = new Map<string, string>();
  const byValue = new Map<string, string>();
  const counts: Redaction["counts"] = {};
  for (const { kind, re, within } of PII) {
    const swap = (m: string) => {
      const existing = byValue.get(m);
      if (existing) return existing;
      counts[kind] = (counts[kind] ?? 0) + 1;
      const ph = `[${kind.toUpperCase()}_${counts[kind]}]`;
      byValue.set(m, ph);
      placeholders.set(ph, m);
      return ph;
    };
    out = out.replace(re, (m: string) => (within ? within(m, swap) : swap(m)));
  }
  return { text: out, placeholders, counts };
}

/** Put the user's own values back into an answer. Unknown placeholders stay as they are. */
export function restorePii(text: string, placeholders: Map<string, string>): string {
  return text.replace(/\[(?:EMAIL|HASH|NPWP|CARD|NIK|PHONE)_\d+\]/g, (ph) => placeholders.get(ph) ?? ph);
}
