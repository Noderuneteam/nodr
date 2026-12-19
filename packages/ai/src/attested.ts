import {
  connectAci,
  type AciConnection,
  type AciReceiptAudit,
  type VerifiedAciIdentity,
} from "@phala/aci-verifier/runtime";
import { contentOf, ProviderError, type AttestationProof, type ChatProvider } from "./provider.js";
import { ACCEPTED_RELEASES, matchRelease, readTdxQuote, type AttestedRelease } from "./releases.js";

/** A verified identity is renewed in the background after this long... */
const RENEW_AFTER_MS = 60 * 60_000;
/** ...and never used past this age, even when renewal keeps failing. */
const MAX_AGE_MS = 3 * 60 * 60_000;
/** After a failed verification, requests fail at once for this long instead of retrying each time. */
const FAILURE_COOLDOWN_MS = 30_000;
/** A replaced connection stays open this long so requests in flight can finish. The longest may take 5 minutes. */
const RETIRE_AFTER_MS = 6 * 60_000;
/** Answers whose receipts can be waiting for their check at the same time. */
const RECEIPT_HISTORY = 256;

/** Checks that must each read "pass". The library's verdict also allows skipped checks; this does not. */
const IDENTITY_CHECKS = ["id-1", "id-2", "id-3", "id-4", "id-6"];
const RECEIPT_CHECKS = ["receipt-1", "receipt-2", "receipt-3", "receipt-4", "upstream-1", "upstream-2"];

type Connection = Pick<AciConnection, "baseURL" | "identity" | "fetch" | "verifyReceipt" | "close">;

export interface AttestedConfig {
  /** An ACI gateway, e.g. https://api.redpill.ai/v1 */
  baseUrl: string;
  apiKey: string;
  model: string;
  label: string;
  /** Deadline for one answer, its verification included. */
  timeoutMs?: number;
  releases?: readonly AttestedRelease[];
  /** Verification events for the service log. Never carries prompts, answers or keys. */
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Tests only. */
  connect?: (options: Parameters<typeof connectAci>[0]) => Promise<Connection>;
  now?: () => number;
}

const passed = (lines: readonly { id: string; status: string }[], ids: readonly string[]) =>
  ids.every(
    (id) =>
      lines.some((l) => l.id === id && l.status === "pass") &&
      !lines.some((l) => l.id === id && l.status !== "pass"),
  );

/** The accepted release of a verified identity; throws when any check did not pass. */
function acceptIdentity(
  identity: VerifiedAciIdentity,
  releases: readonly AttestedRelease[],
): AttestedRelease {
  const { verdict, lines } = identity.transcript;
  const quote = (identity.report as { attestation?: { evidence?: { quote?: unknown } } }).attestation
    ?.evidence?.quote;
  const release =
    typeof quote === "string" ? matchRelease(identity.composeHash, readTdxQuote(quote), releases) : null;
  if (!verdict.verified || !passed(lines, IDENTITY_CHECKS) || !release)
    throw new ProviderError("attestation");
  return release;
}

async function refusal(res: Response): Promise<string | undefined> {
  const data = (await res.json().catch(() => null)) as { error?: { message?: unknown } } | null;
  const message = data?.error?.message;
  return typeof message === "string" ? message.slice(0, 300) : undefined;
}

function acceptReceipt(audit: AciReceiptAudit, model: string): void {
  const { verdict, lines } = audit.transcript;
  const events = (audit.receipt as { event_log?: unknown }).event_log;
  const served =
    Array.isArray(events) &&
    events.some(
      (e) =>
        e?.type === "upstream.verified" &&
        e.result === "verified" &&
        e.required === true &&
        e.model_id === model,
    );
  if (!verdict.verified || !passed(lines, RECEIPT_CHECKS) || !served) throw new ProviderError("attestation");
}

/**
 * Chat client for a model served inside a TEE, where Noderune checks the proof itself:
 *
 * 1. Before anything is sent: the gateway's TDX quote verifies to Intel's root for a fresh nonce,
 *    it runs a reviewed release (software and OS image), and the TLS connection ends inside it.
 * 2. Before an answer is used: the gateway's signed receipt covers exactly the bytes sent and
 *    received, and says an attested upstream served the requested model.
 *
 * If any check fails there is no answer. It never falls back to an unverified connection.
 * Not covered: the gateway's key custody, and the provider's GPU evidence beyond its recorded hash
 * (the gateway appraises that inside its own TEE).
 */
export function createAttestedProvider(cfg: AttestedConfig): ChatProvider {
  if (new URL(cfg.baseUrl).protocol !== "https:") throw new Error("AI_BASE_URL must use https");
  const releases = cfg.releases ?? ACCEPTED_RELEASES;
  const connect = cfg.connect ?? connectAci;
  const now = cfg.now ?? Date.now;
  const log = cfg.log ?? (() => {});
  const timeoutMs = cfg.timeoutMs ?? 20_000;

  let current: { conn: Connection; since: number } | null = null;
  let pending: Promise<Connection> | null = null;
  let failedAt: number | null = null;

  const retire = (conn: Connection) => {
    const t = setTimeout(() => void conn.close().catch(() => {}), RETIRE_AFTER_MS);
    t.unref?.();
  };

  function establish(): Promise<Connection> {
    pending ??= (async () => {
      let conn: Connection | undefined;
      try {
        conn = await connect({
          baseURL: cfg.baseUrl,
          serving: { requireVerified: true, requireReceipt: true },
          policy: { acceptedComposeHashes: releases.map((r) => r.composeHash) },
          timeoutMs: 15_000,
          receiptHistorySize: RECEIPT_HISTORY,
        });
        const release = acceptIdentity(conn.identity, releases);
        const old = current;
        current = { conn, since: now() };
        failedAt = null;
        if (old) retire(old.conn);
        log("ai.attested", { release: release.name });
        return conn;
      } catch (err) {
        if (conn) void conn.close().catch(() => {});
        failedAt = now();
        log("ai.attestation_failed", { code: (err as { code?: unknown }).code ?? "rejected" });
        throw new ProviderError("attestation");
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  async function connection(): Promise<Connection> {
    const cooling = failedAt !== null && now() - failedAt < FAILURE_COOLDOWN_MS;
    if (current) {
      const age = now() - current.since;
      if (age < RENEW_AFTER_MS) return current.conn;
      if (age < MAX_AGE_MS) {
        if (!cooling) void establish().catch(() => {});
        return current.conn;
      }
      retire(current.conn);
      current = null;
    }
    if (cooling && !pending) throw new ProviderError("attestation");
    return establish();
  }

  /** The library may renew an identity on its own: hold it to the same rules every time it is used. */
  function recheck(conn: Connection) {
    try {
      return acceptIdentity(conn.identity, releases);
    } catch (err) {
      if (current?.conn === conn) {
        retire(conn);
        current = null;
      }
      log("ai.identity_rejected", {});
      throw err;
    }
  }

  /** Sends one request and returns the answer's exact text, after its receipt has passed every check. */
  async function exchange(
    body: string,
    servedAs: string,
    signal: AbortSignal,
    retry: boolean,
  ): Promise<string> {
    const conn = await connection();
    recheck(conn);
    let res: Response;
    try {
      res = await conn.fetch(`${conn.baseURL.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
        body,
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw new ProviderError("timeout");
      // A gateway rollout changes its TLS key, so the pinned connection refuses it. Verify the new
      // one once; every other failure is final.
      if (current?.conn === conn) {
        retire(conn);
        current = null;
      }
      if (retry) return exchange(body, servedAs, signal, false);
      throw new ProviderError(
        (err as { name?: unknown }).name === "AciConnectionError" ? "attestation" : "http",
      );
    }
    if (!res.ok) {
      // Only a refusal of the request itself is worth explaining; the rest is between us and the gateway.
      const detail = res.status === 400 || res.status === 422 ? await refusal(res) : undefined;
      if (detail === undefined) await res.body?.cancel().catch(() => {});
      throw new ProviderError("http", res.status, detail);
    }
    const receiptId = res.headers.get("x-receipt-id");
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new ProviderError(signal.aborted ? "timeout" : "bad_response");
    }
    if (!receiptId) throw new ProviderError("attestation");
    let audit: AciReceiptAudit;
    try {
      audit = await conn.verifyReceipt(receiptId);
    } catch (err) {
      log("ai.receipt_failed", { code: (err as { code?: unknown }).code ?? "error" });
      throw new ProviderError("attestation");
    }
    try {
      acceptReceipt(audit, servedAs);
    } catch (err) {
      log("ai.receipt_rejected", {
        checks: audit.transcript.lines.filter((l) => l.status !== "pass").map((l) => `${l.id}:${l.status}`),
      });
      throw err;
    }
    // Renewed while it was answering? Then the answer may come from the new one.
    recheck(conn);
    return text;
  }

  async function withDeadline(ms: number, run: (signal: AbortSignal) => Promise<string>): Promise<string> {
    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        deadline.abort();
        reject(new ProviderError("timeout"));
      }, ms);
    });
    try {
      return await Promise.race([run(deadline.signal), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    label: cfg.label,
    tier: "tee",
    async complete(messages, opts) {
      const body = JSON.stringify({
        model: cfg.model,
        messages,
        max_tokens: opts.maxTokens,
        temperature: 0,
      });
      const text = await withDeadline(timeoutMs, (signal) => exchange(body, cfg.model, signal, true));
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new ProviderError("bad_response");
      }
      return contentOf(data);
    },
    relay(body, opts) {
      const sent = JSON.stringify({ ...body, model: opts.model });
      return withDeadline(opts.timeoutMs, (signal) => exchange(sent, opts.servedAs, signal, true));
    },
    async attestation(): Promise<AttestationProof | null> {
      try {
        const conn = await connection();
        const release = recheck(conn);
        return {
          release: release.name,
          composeHash: release.composeHash,
          mrtd: release.mrtd,
          tlsSpkiSha256: [...conn.identity.tlsSpkiPins],
          keysetDigest: conn.identity.workloadKeysetDigest,
          verifiedAt: new Date(current?.conn === conn ? current.since : now()).toISOString(),
        };
      } catch {
        return null;
      }
    },
  };
}
