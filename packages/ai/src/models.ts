/** A model offered through the AI API. Prices are what the gateway charges us, in micro-dollars per million tokens. */
export interface RelayModel {
  id: string;
  /** The name in the gateway's signed receipt, where it differs from the id. */
  servedAs?: string;
  name: string;
  about: string;
  contextTokens: number;
  cost: { input: number; cached: number; output: number };
}

/** Checked against the gateway's public list on 2026-12-20. Every one runs in a verified enclave. */
export const RELAY_MODELS: readonly RelayModel[] = [
  {
    id: "qwen/qwen4-35b-a3b",
    name: "Qwen4 35B",
    about: "The cheapest, for small jobs and many of them.",
    contextTokens: 1_048_576,
    cost: { input: 60_000, cached: 3_000, output: 360_000 },
  },
  {
    id: "openai/gpt-oss-120b",
    servedAs: "gpt-oss-120b",
    name: "gpt-oss 120B",
    about: "Quick answers.",
    contextTokens: 131_072,
    cost: { input: 150_000, cached: 150_000, output: 600_000 },
  },
  {
    id: "deepseek/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash",
    about: "For everyday coding at a low price.",
    contextTokens: 1_048_576,
    cost: { input: 300_000, cached: 6_000, output: 1_200_000 },
  },
  {
    id: "z-ai/glm-5.3",
    name: "GLM 5.3",
    about: "For coding agents that work through many steps.",
    contextTokens: 1_048_576,
    cost: { input: 1_400_000, cached: 260_000, output: 4_400_000 },
  },
  {
    id: "moonshotai/kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    about: "The most expensive, for the hardest jobs.",
    contextTokens: 1_048_576,
    cost: { input: 2_000_000, cached: 200_000, output: 10_000_000 },
  },
];

export const relayModel = (id: string) => RELAY_MODELS.find((m) => m.id === id);

export interface TokenUsage {
  inputTokens: number;
  /** The part of the input the model had already read, which costs less. */
  cachedTokens: number;
  outputTokens: number;
  /** What the gateway says it charged us, in dollars. */
  costUsd: number | null;
}

const MILLION = 1_000_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** What people pay per million tokens, in micro-dollars: our cost times the markup (12500 = x1.25). */
export function relayPrice(model: RelayModel, markupBps: number): RelayModel["cost"] {
  const up = (n: number) => Number(ceilDiv(BigInt(n) * BigInt(markupBps), 10_000n));
  return { input: up(model.cost.input), cached: up(model.cost.cached), output: up(model.cost.output) };
}

/**
 * The most an answer can cost. A token is never shorter than one byte, so the size of the input in
 * bytes is a limit on its tokens that nobody can get around.
 */
export function relayHold(
  model: RelayModel,
  markupBps: number,
  inputBytes: number,
  maxOutputTokens: number,
): bigint {
  const p = relayPrice(model, markupBps);
  return ceilDiv(BigInt(inputBytes) * BigInt(p.input) + BigInt(maxOutputTokens) * BigInt(p.output), MILLION);
}

/** The listed price for these tokens, or our cost plus the markup if the gateway has become more expensive. */
export function relayCharge(model: RelayModel, markupBps: number, u: TokenUsage): bigint {
  const p = relayPrice(model, markupBps);
  const cached = Math.min(u.cachedTokens, u.inputTokens);
  const listed = ceilDiv(
    BigInt(u.inputTokens - cached) * BigInt(p.input) +
      BigInt(cached) * BigInt(p.cached) +
      BigInt(u.outputTokens) * BigInt(p.output),
    MILLION,
  );
  const actual =
    u.costUsd === null ? 0n : ceilDiv(BigInt(Math.ceil(u.costUsd * 1e6)) * BigInt(markupBps), 10_000n);
  return listed > actual ? listed : actual;
}
