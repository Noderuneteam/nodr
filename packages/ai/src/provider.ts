export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

/** What Noderune verified about the enclave its AI requests go to. Public values only. */
export interface AttestationProof {
  /** Reviewed gateway release, as published on GitHub. */
  release: string;
  composeHash: string;
  mrtd: string;
  tlsSpkiSha256: string[];
  keysetDigest: string;
  verifiedAt: string;
}

export interface ChatProvider {
  /** Shown to users next to every answer. */
  label: string;
  /**
   * "tee": the model runs in a confidential-computing enclave and Noderune verified the proof for
   * every answer it returns. Never silently replaced by a non-TEE model or an unverified connection.
   */
  tier: "tee" | "standard";
  complete(messages: ChatMessage[], opts: { maxTokens: number }): Promise<string>;
  /**
   * Sends a prepared chat completion to another model of the same gateway and returns the answer as it
   * came, once its receipt has been checked. Absent for standard providers: the AI API promises the proof.
   */
  relay?(
    body: Record<string, unknown>,
    opts: { model: string; servedAs: string; timeoutMs: number },
  ): Promise<string>;
  /** The current proof, or null when verification fails. Absent for standard providers. */
  attestation?(): Promise<AttestationProof | null>;
}

export class ProviderError extends Error {
  constructor(
    readonly reason: "timeout" | "http" | "bad_response" | "attestation",
    readonly status?: number,
    /** The gateway's own words about a request it refused. May quote the request: never log it. */
    readonly detail?: string,
  ) {
    super(`AI provider error: ${reason}${status ? ` ${status}` : ""}`);
  }
}

export interface OpenAiCompatibleConfig {
  /** e.g. https://api.redpill.ai/v1 */
  baseUrl: string;
  apiKey: string;
  model: string;
  label: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The reply text of a chat completion, capped in length. */
export function contentOf(data: unknown): string {
  const content = (data as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message
    ?.content;
  if (typeof content !== "string" || content.length === 0) throw new ProviderError("bad_response");
  return content.slice(0, 20_000);
}

/**
 * Chat-completions client for any OpenAI-compatible endpoint, tier "standard": nothing about the
 * machine is verified. TEE models go through createAttestedProvider instead. Errors never
 * carry the prompt or the provider's response body, so nothing sensitive reaches the logs.
 */
export function createOpenAiCompatibleProvider(cfg: OpenAiCompatibleConfig): ChatProvider {
  const base = new URL(cfg.baseUrl);
  if (base.protocol !== "https:") throw new Error("AI_BASE_URL must use https");
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const doFetch = cfg.fetch ?? fetch;

  return {
    label: cfg.label,
    tier: "standard",
    async complete(messages, opts) {
      const signal = AbortSignal.timeout(cfg.timeoutMs ?? 20_000);
      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify({ model: cfg.model, messages, max_tokens: opts.maxTokens, temperature: 0 }),
          signal,
        });
      } catch (err) {
        throw new ProviderError((err as Error).name === "TimeoutError" ? "timeout" : "http");
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new ProviderError("http", res.status);
      }
      let data: unknown;
      try {
        data = await res.json();
      } catch {
        throw new ProviderError(signal.aborted ? "timeout" : "bad_response");
      }
      return contentOf(data);
    },
  };
}
