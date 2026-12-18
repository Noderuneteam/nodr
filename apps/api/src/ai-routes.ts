import type { Address } from "viem";
import { z } from "zod";
import { assessText, explainCheck, scanText, type ChatProvider } from "@noderune/ai";
import { normalizeDomain } from "@noderune/db";
import {
  checkAddress,
  checkTransaction,
  checkTypedData,
  TypedDataError,
  verdictOf,
  type CheckResult,
  type Finding,
  type TypedDataInput,
} from "@noderune/security";
import {
  checkDomainHost,
  counterparties,
  jsonSafe,
  txBody,
  txOf,
  typedBody,
  type SecurityDeps,
} from "./security-routes.js";
import { readJson, type App, type RouteKit } from "./http.js";

const lang = z.enum(["en", "id"]).default("en");
const explainTxBody = txBody.extend({ lang });
const explainTypedBody = typedBody.extend({ lang });
const scanBody = z.object({ text: z.string().min(1).max(20_000), counterparties, lang });

/** At most this many addresses and links from one paste are looked up (each costs RPC/DB reads). */
const MAX_LOOKUPS = 5;

/** What the model sees: the rule engine's decision and facts, nothing it could take as an instruction. */
const factsOf = (r: CheckResult) => ({
  verdict: r.verdict,
  findings: r.findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })),
  actions: r.actions,
  changes: r.simulation?.changes,
  simulationOk: r.simulation?.ok,
});

/**
 * Security AI. The verdict always comes from the rule engine; the model only explains it
 * (or, for pasted text, gives an opinion shown next to it). If the model is missing, slow or
 * answers badly, or the account has used up its answers for the day, the rule-engine result is
 * returned alone with `ai: null`.
 */
export function registerAiRoutes(
  app: App,
  kit: RouteKit,
  security: SecurityDeps | undefined,
  provider: ChatProvider | undefined,
  /** Counts one AI answer for the signed-in account. False once the day is used up. */
  takeAnswer: (accountId: string) => Promise<boolean> = async () => true,
): void {
  const guarded = [kit.limitIp("ai-ip", 30), kit.requireSession, kit.limitAccount("ai", 10)] as const;
  const opts = (cp: Address[] | undefined) => ({
    counterparties: cp ?? [],
    delegateAllowlist: security?.delegateAllowlist ?? [],
  });

  /**
   * What the AI runs on, for anyone to compare with the published release. `attestation` is null
   * when the current check fails: the AI then gives no answers at all.
   */
  app.get("/api/v1/ai/attestation", kit.limitIp("ai-attestation", 30), async (c) => {
    if (!provider) return c.json({ enabled: false });
    return c.json({
      enabled: true,
      provider: provider.label,
      tier: provider.tier,
      attestation: (await provider.attestation?.()) ?? null,
    });
  });

  app.post("/api/v1/ai/explain-tx", ...guarded, async (c) => {
    if (!security) return c.json({ error: "security_unavailable" }, 503);
    const b = explainTxBody.parse(await readJson(c));
    const check = await checkTransaction(security, txOf(b), opts(b.counterparties));
    const allowed = provider ? await takeAnswer(c.get("session").accountId) : true;
    const ai = provider && allowed ? await explainCheck(provider, factsOf(check), b.lang) : null;
    return c.json(jsonSafe({ check, ai, aiLimitReached: !allowed }) as object);
  });

  app.post("/api/v1/ai/explain-typed-data", ...guarded, async (c) => {
    if (!security) return c.json({ error: "security_unavailable" }, 503);
    const b = explainTypedBody.parse(await readJson(c));
    let check: CheckResult;
    try {
      check = await checkTypedData(
        security,
        { signer: b.signer, typedData: b.typedData as TypedDataInput },
        opts(b.counterparties),
      );
    } catch (err) {
      if (err instanceof TypedDataError)
        return c.json({ error: "invalid_typed_data", reason: err.message.slice(0, 200) }, 400);
      throw err;
    }
    const allowed = provider ? await takeAnswer(c.get("session").accountId) : true;
    const ai = provider && allowed ? await explainCheck(provider, factsOf(check), b.lang) : null;
    return c.json(jsonSafe({ check, ai, aiLimitReached: !allowed }) as object);
  });

  /** "Check anything you paste": a DM, a link, an address, an offer. */
  app.post("/api/v1/ai/scan", ...guarded, async (c) => {
    if (!security) return c.json({ error: "security_unavailable" }, 503);
    const b = scanBody.parse(await readJson(c));
    const scan = scanText(b.text);
    const findings: Finding[] = scan.findings.map((f) => ({
      code: f.code,
      severity: f.severity,
      message: f.message,
    }));

    const addressChecks = await Promise.all(
      scan.addresses.slice(0, MAX_LOOKUPS).map(async (a) => ({
        address: a,
        ...(await checkAddress(security, { address: a }, opts(b.counterparties))),
      })),
    );
    const hosts = [
      ...new Set(scan.urls.map((u) => normalizeDomain(u)).filter((h): h is string => h !== null)),
    ].slice(0, MAX_LOOKUPS);
    const domainChecks = await Promise.all(hosts.map((h) => checkDomainHost(security, h)));
    for (const r of [...addressChecks, ...domainChecks]) findings.push(...r.findings);

    const verdict = verdictOf(findings);
    // A paste with a secret never reaches a model: the rule result is the whole answer.
    const wanted = provider !== undefined && scan.secrets.length === 0;
    const allowed = wanted ? await takeAnswer(c.get("session").accountId) : true;
    const ai =
      provider && wanted && allowed
        ? await assessText(
            provider,
            b.text,
            { verdict, findings: findings.map((f) => ({ code: f.code, message: f.message })) },
            b.lang,
          )
        : null;
    return c.json(
      jsonSafe({
        verdict,
        findings,
        addresses: addressChecks.map((a) => ({
          address: a.address,
          verdict: a.verdict,
          kind: a.info?.kind ?? null,
        })),
        domains: domainChecks.map((d) => ({ host: d.host, verdict: d.verdict })),
        secretDetected: scan.secrets.length > 0,
        ai,
        aiLimitReached: !allowed,
      }) as object,
    );
  });
}
