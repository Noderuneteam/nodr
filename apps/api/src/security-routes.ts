import { getAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  checkAddress,
  checkTransaction,
  checkTypedData,
  TypedDataError,
  type EngineDeps,
  type Finding,
  type TxInput,
  type TypedDataInput,
} from "@noderune/security";
import { listCheckedTokens, normalizeDomain, type Db } from "@noderune/db";
import { checkedTokens } from "./checked-tokens.js";
import type { KnownSites } from "./known-sites.js";
import { addressField, readJson, type App, type AppContext, type RouteKit } from "./http.js";

export interface SecurityDeps extends EngineDeps {
  /** EIP-7702 delegates treated as known smart-account code. */
  delegateAllowlist: Address[];
  listedDomain(domain: string): Promise<{ domain: string; reason: string } | null>;
  /** Phishing sites from a public list. Separate from our own. */
  knownSites?: KnownSites;
  /** What a contract calls itself as a token. Null if it is not one. Without it no token is listed. */
  tokenSymbol?(contract: Address): Promise<string | null>;
}

const uint = z
  .union([
    z.string().regex(/^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/),
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ])
  .transform((v) => BigInt(v));
const bytes = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2})*$/)
  .max(2 + 2 * 48_000) as unknown as z.ZodType<Hex>;
export const counterparties = z.array(addressField).max(100).optional();

export const txBody = z.object({
  from: addressField,
  to: addressField.optional(),
  value: uint.optional(),
  data: bytes.optional(),
  authorizationList: z
    .array(z.object({ chainId: uint, address: addressField, nonce: uint }))
    .max(8)
    .optional(),
  counterparties,
});

const field = z.object({ name: z.string().min(1).max(64), type: z.string().min(1).max(128) });
export const typedBody = z.object({
  signer: addressField,
  typedData: z.object({
    domain: z.record(z.string(), z.unknown()),
    types: z
      .record(z.string(), z.array(field).max(64))
      .refine((t) => Object.keys(t).length <= 32, "too many types"),
    primaryType: z.string().min(1).max(64),
    message: z.record(z.string(), z.unknown()),
  }),
  counterparties,
});

const addressBody = z.object({ address: addressField, counterparties });
const domainBody = z.object({ url: z.string().min(1).max(2048) });

export const txOf = (b: z.infer<typeof txBody>): TxInput => ({
  from: b.from,
  ...(b.to ? { to: b.to } : {}),
  ...(b.value !== undefined ? { value: b.value } : {}),
  ...(b.data ? { data: b.data } : {}),
  ...(b.authorizationList ? { authorizationList: b.authorizationList } : {}),
});

/** JSON cannot carry bigint: send integers as decimal strings. */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

/**
 * "Check before you sign". Open to anyone (no session), rate-limited per IP: these calls
 * cost RPC reads. Every verdict comes from deterministic rules; when a check cannot run,
 * the answer is BLOCK, never ALLOW.
 */
export function registerSecurityRoutes(
  app: App,
  kit: RouteKit,
  db: Db,
  deps: SecurityDeps | undefined,
): void {
  const noteToken = deps?.tokenSymbol ? checkedTokens(db, deps.tokenSymbol) : undefined;
  const unavailable = (c: AppContext) => c.json({ error: "security_unavailable" }, 503);
  const opts = (cp: Address[] | undefined) => ({
    counterparties: cp ?? [],
    delegateAllowlist: deps?.delegateAllowlist ?? [],
  });

  app.post("/api/v1/check/tx", kit.limitIp("check-tx", 30), async (c) => {
    if (!deps) return unavailable(c);
    const b = txBody.parse(await readJson(c));
    const result = await checkTransaction(deps, txOf(b), opts(b.counterparties));
    return c.json(jsonSafe(result) as object);
  });

  app.post("/api/v1/check/typed-data", kit.limitIp("check-typed", 60), async (c) => {
    if (!deps) return unavailable(c);
    const b = typedBody.parse(await readJson(c));
    try {
      const result = await checkTypedData(
        deps,
        { signer: b.signer, typedData: b.typedData as TypedDataInput },
        opts(b.counterparties),
      );
      return c.json(jsonSafe(result) as object);
    } catch (err) {
      if (err instanceof TypedDataError)
        return c.json({ error: "invalid_typed_data", reason: err.message.slice(0, 200) }, 400);
      throw err;
    }
  });

  app.post("/api/v1/check/address", kit.limitIp("check-address", 60), async (c) => {
    if (!deps) return unavailable(c);
    const b = addressBody.parse(await readJson(c));
    const result = await checkAddress(deps, { address: b.address }, opts(b.counterparties));
    // Not waited for: the answer never depends on the public list, not even on whether it can be written.
    if (result.info?.kind === "contract") noteToken?.(kit.clientIp(c), result.info.address).catch(() => {});
    return c.json(jsonSafe(result) as object);
  });

  app.get("/api/v1/checks/tokens", kit.limitIp("checked-tokens", 60), async (c) => {
    const tokens = await listCheckedTokens(db);
    return c.json({
      tokens: tokens.map((t) => ({
        address: getAddress(t.address),
        symbol: t.symbol,
        times: t.times,
        checkedHour: t.checkedHour.toISOString(),
        listed: t.listed,
      })),
    });
  });

  app.post("/api/v1/check/domain", kit.limitIp("check-domain", 60), async (c) => {
    if (!deps) return unavailable(c);
    const b = domainBody.parse(await readJson(c));
    const host = normalizeDomain(b.url);
    if (!host) return c.json({ error: "invalid_domain" }, 400);
    return c.json(jsonSafe(await checkDomainHost(deps, host)) as object);
  });

  app.get("/api/v1/threats/known", kit.limitIp("threats-known", 120), (c) => {
    if (!deps?.knownSites) return unavailable(c);
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ ...deps.knownSites.info(), source: "https://github.com/MetaMask/eth-phishing-detect" });
  });
}

/** Threat-list and look-alike check for a normalized hostname. Fails closed. */
export async function checkDomainHost(
  deps: Pick<SecurityDeps, "listedDomain" | "knownSites">,
  host: string,
): Promise<{ verdict: "ALLOW" | "WARN" | "BLOCK"; host: string; findings: Finding[] }> {
  const findings: Finding[] = [];
  let hit: { domain: string; reason: string } | null;
  try {
    hit = await deps.listedDomain(host);
  } catch {
    return {
      verdict: "BLOCK",
      host,
      findings: [
        {
          code: "CHECK_UNAVAILABLE",
          severity: "block",
          message: "Could not complete the threat list check. Do not connect until it can be checked.",
        },
      ],
    };
  }
  if (hit) {
    findings.push({
      code: "LISTED_THREAT",
      severity: "block",
      message: `${hit.domain} is on the Collective Immunity threat list (${hit.reason}).`,
      evidence: { domain: hit.domain, reason: hit.reason },
    });
  }
  const known = deps.knownSites?.find(host);
  if (known) {
    findings.push({
      code: "KNOWN_PHISHING",
      severity: "block",
      message: `${known} is on MetaMask's public list of phishing sites. Do not connect a wallet or sign anything there.`,
      evidence: { domain: known },
    });
  }
  if (host.split(".").some((label) => label.startsWith("xn--"))) {
    findings.push({
      code: "LOOKALIKE_DOMAIN",
      severity: "warn",
      message: `${host} uses non-Latin characters that can imitate a familiar name. Check the address bar letter by letter.`,
      evidence: { host },
    });
  }
  const verdict = findings.some((f) => f.severity === "block") ? "BLOCK" : findings.length ? "WARN" : "ALLOW";
  return { verdict, host, findings };
}
