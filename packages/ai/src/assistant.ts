import { z } from "zod";
import { findSecrets, redactPii, restorePii } from "./guard.js";
import { assessMessages, explainMessages, judgeMessages, type Language } from "./prompt.js";
import type { ChatMessage, ChatProvider } from "./provider.js";

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.slice(0, max));

const explanationSchema = z.object({
  summary: text(280),
  points: z
    .array(text(200))
    .max(8)
    .transform((p) => p.slice(0, 5)),
  advice: text(200),
});
const assessmentSchema = z.object({
  risk: z.enum(["safe", "suspicious", "dangerous"]),
  summary: text(280),
  points: z
    .array(text(200))
    .max(8)
    .transform((p) => p.slice(0, 5)),
});
const judgeSchema = z.object({ answer: z.enum(["agree", "disagree", "unsure"]), reason: text(300) });

export type Explanation = z.infer<typeof explanationSchema>;
export type Assessment = z.infer<typeof assessmentSchema>;

export interface AiMeta {
  provider: string;
  tier: "tee" | "standard";
}

/** First JSON object in a model reply (models sometimes wrap it in prose or a code fence). */
function firstJson(reply: string): unknown {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(reply.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** A reply must never carry a secret back to the user's screen or logs, even one it made up. */
const hasSecret = (v: unknown) => findSecrets(JSON.stringify(v)).length > 0;

async function ask<T>(
  provider: ChatProvider,
  messages: ChatMessage[],
  schema: z.ZodType<T>,
  maxTokens: number,
): Promise<T | null> {
  // The guard runs on the final prompt too: nothing secret leaves, whatever the caller built.
  if (messages.some((m) => findSecrets(m.content).length > 0))
    throw new Error("refusing to send a secret to an AI provider");
  const reply = await provider.complete(messages, { maxTokens });
  const parsed = schema.safeParse(firstJson(reply));
  if (!parsed.success || hasSecret(parsed.data)) return null;
  return parsed.data;
}

/**
 * Plain-language explanation of a rule-engine result. Returns null when the model is
 * unavailable or answers badly; callers then show the rule-engine result on its own.
 */
export async function explainCheck(
  provider: ChatProvider,
  facts: unknown,
  lang: Language,
): Promise<(Explanation & AiMeta) | null> {
  try {
    const r = await ask(provider, explainMessages(facts, lang), explanationSchema, 600);
    return r && { ...r, provider: provider.label, tier: provider.tier };
  } catch {
    return null;
  }
}

/**
 * AI opinion on pasted content. Secrets never reach this function's provider call (the caller
 * must stop first; this re-checks). Personal data is replaced by placeholders before sending and
 * put back only in the answer.
 */
export async function assessText(
  provider: ChatProvider,
  pasted: string,
  facts: unknown,
  lang: Language,
): Promise<(Assessment & AiMeta) | null> {
  if (findSecrets(pasted).length > 0) return null;
  const red = redactPii(pasted);
  try {
    const r = await ask(provider, assessMessages(red.text, facts, lang), assessmentSchema, 600);
    if (!r) return null;
    return {
      risk: r.risk,
      summary: restorePii(r.summary, red.placeholders),
      points: r.points.map((p) => restorePii(p, red.placeholders)),
      provider: provider.label,
      tier: provider.tier,
    };
  } catch {
    return null;
  }
}

/** Second opinion for Collective Immunity. Anything but a clean "agree" counts as not agreeing. */
export async function judgeReport(
  provider: ChatProvider,
  facts: unknown,
  note: string | null,
): Promise<"agree" | "disagree" | "unsure"> {
  try {
    const safeNote = note && findSecrets(note).length === 0 ? redactPii(note).text : null;
    const r = await ask(provider, judgeMessages(facts, safeNote), judgeSchema, 300);
    return r?.answer ?? "unsure";
  } catch {
    return "unsure";
  }
}
