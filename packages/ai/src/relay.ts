import { z } from "zod";
import { ProviderError } from "./provider.js";
import type { TokenUsage } from "./models.js";

/** Longest answer, thinking included. It has to fit in the time one answer may take. */
export const MAX_OUTPUT_TOKENS = 16_384;

const text = z.union([
  z.string(),
  z.array(z.object({ type: z.literal("text"), text: z.string() })).max(1_000),
]);
const toolName = z.string().min(1).max(128);
const message = z.object({
  role: z
    .enum(["system", "developer", "user", "assistant", "tool"])
    .transform((r) => (r === "developer" ? "system" : r)),
  content: text.nullish(),
  name: z.string().max(128).optional(),
  reasoning_content: z.string().nullish(),
  tool_call_id: z.string().max(256).optional(),
  tool_calls: z
    .array(
      z.object({
        id: z.string().max(256),
        type: z.literal("function"),
        function: z.object({ name: toolName, arguments: z.string() }),
      }),
    )
    .max(256)
    .optional(),
});
const count = z.number().int().min(1);

/**
 * The part of a chat completion request that is passed on. Everything else is left out without a
 * word: tools send fields of their own, and some of those name the user or pick another provider.
 */
export const relayRequest = z.object({
  model: z.string().min(1).max(200),
  messages: z.array(message).min(1).max(5_000),
  max_tokens: count.nullish(),
  max_completion_tokens: count.nullish(),
  n: z.literal(1).nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  top_p: z.number().min(0).max(1).nullish(),
  frequency_penalty: z.number().min(-2).max(2).nullish(),
  presence_penalty: z.number().min(-2).max(2).nullish(),
  seed: z.number().int().nullish(),
  stop: z.union([z.string(), z.array(z.string()).max(4)]).nullish(),
  reasoning_effort: z
    .string()
    .regex(/^[a-z]{1,10}$/)
    .nullish(),
  response_format: z
    .object({
      type: z.enum(["text", "json_object", "json_schema"]),
      json_schema: z.record(z.string(), z.unknown()).optional(),
    })
    .nullish(),
  tools: z
    .array(
      z.object({
        type: z.literal("function"),
        function: z.object({
          name: toolName,
          description: z.string().optional(),
          parameters: z.record(z.string(), z.unknown()).optional(),
          strict: z.boolean().nullish(),
        }),
      }),
    )
    .max(256)
    .nullish(),
  tool_choice: z
    .union([
      z.enum(["none", "auto", "required"]),
      z.object({ type: z.literal("function"), function: z.object({ name: toolName }) }),
    ])
    .nullish(),
  parallel_tool_calls: z.boolean().nullish(),
  stream: z.boolean().nullish(),
  stream_options: z.object({ include_usage: z.boolean().nullish() }).nullish(),
});
export type RelayRequest = z.infer<typeof relayRequest>;

export interface PreparedRelay {
  body: Record<string, unknown>;
  stream: boolean;
  /** The caller asked for token counts in a streamed answer. */
  wantsUsage: boolean;
  maxOutputTokens: number;
  /** An upper limit for the input, in bytes: what is sent, plus what a model's template adds around it. */
  inputBytes: number;
}

export function prepareRelay(r: RelayRequest): PreparedRelay {
  const { max_completion_tokens, max_tokens, stream, stream_options, n: _n, ...rest } = r;
  const maxOutputTokens = Math.min(
    max_completion_tokens ?? max_tokens ?? MAX_OUTPUT_TOKENS,
    MAX_OUTPUT_TOKENS,
  );
  const body: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null && v !== undefined)),
    max_tokens: maxOutputTokens,
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
  const pieces = r.messages.length + (r.tools?.length ?? 0);
  return {
    body,
    stream: stream === true,
    wantsUsage: stream_options?.include_usage === true,
    maxOutputTokens,
    inputBytes: Buffer.byteLength(JSON.stringify(body)) + pieces * 64 + 1_024,
  };
}

const usageShape = z.object({
  prompt_tokens: z.number().int().min(0),
  completion_tokens: z.number().int().min(0),
  prompt_tokens_details: z.object({ cached_tokens: z.number().int().min(0).nullish() }).nullish(),
  cost: z.number().min(0).max(1_000).nullish(),
});
type Part = { choices?: unknown; usage?: unknown };

function readPart(json: string): Part {
  try {
    const v: unknown = JSON.parse(json);
    if (v !== null && typeof v === "object") return v as Part;
  } catch {
    // Not an answer we can account for.
  }
  throw new ProviderError("bad_response");
}
const hasChoices = (p: Part) => Array.isArray(p.choices) && p.choices.length > 0;

/** A checked answer, taken apart: what it used, and the text to pass on once the price is known. */
export function readRelayAnswer(
  raw: string,
  o: { stream: boolean; wantsUsage: boolean },
): { usage: TokenUsage; finish(chargedUsd: number): string } {
  const parts = o.stream
    ? raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter((l) => l !== "" && l !== "[DONE]")
        .map(readPart)
    : [readPart(raw)];
  const reported = parts.filter((p) => p.usage !== undefined && p.usage !== null).at(-1)?.usage;
  const usage = usageShape.safeParse(reported);
  // Without choices there is no answer, and without counts there is no way to tell its price.
  if (!usage.success || !parts.some(hasChoices)) throw new ProviderError("bad_response");
  const u = usage.data;

  return {
    usage: {
      inputTokens: u.prompt_tokens,
      cachedTokens: u.prompt_tokens_details?.cached_tokens ?? 0,
      outputTokens: u.completion_tokens,
      costUsd: u.cost ?? null,
    },
    finish(chargedUsd) {
      const charged = { ...(reported as object), cost: chargedUsd };
      if (!o.stream) return JSON.stringify({ ...parts[0], usage: charged });
      const lines = parts.flatMap(({ usage: _usage, ...p }) =>
        hasChoices(p) ? [`data: ${JSON.stringify(p)}\n\n`] : [],
      );
      if (o.wantsUsage) {
        const { choices: _choices, usage: _last, ...frame } = parts.at(-1)!;
        lines.push(`data: ${JSON.stringify({ ...frame, choices: [], usage: charged })}\n\n`);
      }
      return lines.join("") + "data: [DONE]\n\n";
    },
  };
}
