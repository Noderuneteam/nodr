import { z } from "zod";
import { createAttestedProvider } from "./attested.js";
import { createOpenAiCompatibleProvider, type ChatProvider } from "./provider.js";

const schema = z.object({
  AI_BASE_URL: z.string().url().optional(),
  AI_API_KEY: z.string().min(8).optional(),
  AI_MODEL: z.string().min(1).max(200).optional(),
  /**
   * "tee": AI_BASE_URL is an ACI gateway (RedPill / Phala) and every answer is attested, or there is
   * no answer. "standard": any OpenAI-compatible endpoint, nothing verified.
   */
  AI_TIER: z.enum(["tee", "standard"]).default("tee"),
  /** Shown to users next to every answer. */
  AI_LABEL: z.string().min(1).max(120).optional(),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(20_000),
});

/**
 * The Security AI provider, or undefined when AI is not configured. All of AI_BASE_URL,
 * AI_API_KEY and AI_MODEL, or none: a half-configured provider is an error, not a fallback.
 */
export function loadAiProvider(
  env: Record<string, string | undefined> = process.env,
  log?: (event: string, data?: Record<string, unknown>) => void,
): ChatProvider | undefined {
  const parsed = schema.safeParse(env);
  // Issues name the field only; values (the key) are never echoed.
  if (!parsed.success)
    throw new Error(
      `Invalid AI configuration: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  const c = parsed.data;
  const set = [c.AI_BASE_URL, c.AI_API_KEY, c.AI_MODEL].filter(Boolean).length;
  if (set === 0) return undefined;
  if (set !== 3)
    throw new Error("Invalid AI configuration: set AI_BASE_URL, AI_API_KEY and AI_MODEL together, or none");
  const common = {
    baseUrl: c.AI_BASE_URL!,
    apiKey: c.AI_API_KEY!,
    model: c.AI_MODEL!,
    label: c.AI_LABEL ?? c.AI_MODEL!,
    timeoutMs: c.AI_TIMEOUT_MS,
  };
  return c.AI_TIER === "tee"
    ? createAttestedProvider({ ...common, ...(log ? { log } : {}) })
    : createOpenAiCompatibleProvider(common);
}
