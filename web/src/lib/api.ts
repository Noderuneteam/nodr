import type { Request } from "./detect";

export type Verdict = "ALLOW" | "WARN" | "BLOCK";
export interface Finding {
  code: string;
  severity: "info" | "warn" | "block";
  message: string;
  evidence?: Record<string, string>;
}
export type Action = { kind: string } & Record<string, unknown>;
export interface AssetChange {
  asset: string;
  token?: string;
  delta: string;
  uiMultiplier?: string;
}
export interface CheckResult {
  verdict: Verdict;
  findings: Finding[];
  actions?: Action[];
  simulation?: { ok: boolean; error?: string; changes: AssetChange[]; blockNumber?: string };
  fingerprint?: string;
  host?: string;
  info?: { address: string; kind: "eoa" | "delegated" | "contract"; delegate?: string };
}

export class CheckError extends Error {}

const ROUTES: Record<Request["kind"], string> = {
  address: "address",
  domain: "domain",
  tx: "tx",
  typed: "typed-data",
};

function body(r: Request): unknown {
  switch (r.kind) {
    case "address":
      return { address: r.address };
    case "domain":
      return { url: r.url };
    case "tx":
      return r.tx;
    case "typed":
      return { signer: r.signer, typedData: r.typedData };
  }
}

/** A failed check never reads as safe: every error path tells the person not to sign yet. */
export async function runCheck(r: Request, signal: AbortSignal): Promise<CheckResult> {
  let res: Response;
  try {
    res = await fetch(`/api/v1/check/${ROUTES[r.kind]}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body(r)),
      // Nobody needs to know who is asking.
      credentials: "omit",
      signal,
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new CheckError(
      "Noderune could not be reached, so nothing was checked. Do not sign yet. Check your connection and try again.",
    );
  }
  if (res.ok) {
    const out = (await res.json().catch(() => null)) as CheckResult | null;
    if (
      out &&
      (out.verdict === "ALLOW" || out.verdict === "WARN" || out.verdict === "BLOCK") &&
      Array.isArray(out.findings)
    )
      return out;
    throw new CheckError("The answer was incomplete, so nothing was checked. Do not sign yet. Try again.");
  }
  if (res.status === 429)
    throw new CheckError("Too many checks in one minute. Do not sign yet. Wait a minute and try again.");
  if (res.status === 400)
    throw new CheckError(
      "Part of this request is malformed, so it could not be checked. Do not sign it. Copy the whole request again.",
    );
  throw new CheckError("The check could not run. Do not sign yet. Try again in a moment.");
}
