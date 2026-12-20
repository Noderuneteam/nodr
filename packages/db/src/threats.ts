import type { Queryable } from "./db.js";

export type ThreatKind = "address" | "domain";
export type ThreatSource = "seed" | "report" | "manual";

const ADDRESS = /^0x[0-9a-f]{40}$/;
const MAX_LOOKUP = 200;

/** Lowercase ASCII hostname (IDNs become punycode), or null if `input` is not a hostname. */
export function normalizeDomain(input: string): string | null {
  const raw = input.trim().toLowerCase();
  if (!raw || raw.length > 2048) return null;
  try {
    const host = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname.replace(/\.$/, "");
    return /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(host) && host.length <= 253 ? host : null;
  } catch {
    return null;
  }
}

/** Listed addresses among `addresses`, with the reason each was listed. Keys keep the caller's spelling. */
export async function listedAddresses<A extends string>(
  q: Queryable,
  addresses: A[],
): Promise<Map<A, string>> {
  const byLower = new Map<string, A>();
  for (const a of addresses.slice(0, MAX_LOOKUP)) {
    const l = a.toLowerCase();
    if (ADDRESS.test(l)) byLower.set(l, a);
  }
  const out = new Map<A, string>();
  if (byLower.size === 0) return out;
  const { rows } = await q.query<{ value: string; reason: string }>(
    "SELECT value, reason FROM threat_entries WHERE kind = 'address' AND delisted_at IS NULL AND value = ANY($1::text[])",
    [[...byLower.keys()]],
  );
  for (const r of rows) out.set(byLower.get(r.value)!, r.reason);
  return out;
}

/** The listed domain (or listed parent domain) for `domain`, with its reason. */
export async function listedDomain(
  q: Queryable,
  domain: string,
): Promise<{ domain: string; reason: string } | null> {
  const host = normalizeDomain(domain);
  if (!host) return null;
  const parts = host.split(".");
  const candidates = parts.slice(0, -1).map((_, i) => parts.slice(i).join("."));
  const { rows } = await q.query<{ value: string; reason: string }>(
    "SELECT value, reason FROM threat_entries WHERE kind = 'domain' AND delisted_at IS NULL AND value = ANY($1::text[]) ORDER BY length(value) DESC LIMIT 1",
    [candidates],
  );
  return rows[0] ? { domain: rows[0].value, reason: rows[0].reason } : null;
}

/** List a threat. Returns false if it is already listed. */
export async function addThreat(
  q: Queryable,
  t: { kind: ThreatKind; value: string; reason: string; source: ThreatSource; reportId?: string },
): Promise<boolean> {
  const value = t.kind === "domain" ? normalizeDomain(t.value) : t.value.toLowerCase();
  if (!value || (t.kind === "address" && !ADDRESS.test(value))) throw new Error(`Invalid ${t.kind}`);
  const reason = t.reason.trim().slice(0, 200);
  if (!reason) throw new Error("Reason is required");
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO threat_entries (kind, value, reason, source, report_id) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (kind, value) WHERE delisted_at IS NULL DO NOTHING RETURNING id::text`,
    [t.kind, value, reason, t.source, t.reportId ?? null],
  );
  return rows.length === 1;
}

/** Delist a threat. Returns false if it was not listed. */
export async function removeThreat(q: Queryable, kind: ThreatKind, value: string): Promise<boolean> {
  const v = kind === "domain" ? normalizeDomain(value) : value.toLowerCase();
  if (!v) return false;
  const { rows } = await q.query<{ id: string }>(
    "UPDATE threat_entries SET delisted_at = now() WHERE kind = $1 AND value = $2 AND delisted_at IS NULL RETURNING id::text",
    [kind, v],
  );
  return rows.length === 1;
}
