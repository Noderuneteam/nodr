import { z } from "zod";

/** A line left empty in the env file means "not set", not zero. */
const empty = (v: unknown) => (v === "" ? undefined : v);
const bps = (fallback: number) =>
  z.preprocess(empty, z.coerce.number().int().min(0).max(5_000).default(fallback));
const perDay = (fallback: number) =>
  z.preprocess(empty, z.coerce.number().int().min(0).max(100_000).default(fallback));

const schema = z.object({
  /** Contract address. Empty until launch: every token perk is off. */
  TOKEN_ADDRESS: z.preprocess(
    empty,
    z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/)
      .optional(),
  ),
  TOKEN_DECIMALS: z.preprocess(empty, z.coerce.number().int().min(0).max(36).default(18)),
  /** Whole tokens held on average over 7 days to count as a holder. */
  TOKEN_HOLDER_MIN: z.preprocess(
    empty,
    z
      .string()
      .regex(/^[1-9]\d{0,17}$/)
      .optional(),
  ),
  TOKEN_DISCOUNT_GPU_BPS: bps(1_000),
  TOKEN_DISCOUNT_SERVICES_BPS: bps(2_500),
  /** Whole tokens for the first verified report of a target. 0: no rewards are recorded. */
  TOKEN_REPORT_REWARD: z.preprocess(
    empty,
    z
      .string()
      .regex(/^\d{1,18}$/)
      .default("0"),
  ),
  /** AI answers per account and day: paid by us, so limited with or without a token. */
  AI_PER_DAY: perDay(30),
  AI_PER_DAY_HOLDER: perDay(150),
});

export interface TokenInfo {
  address: `0x${string}`;
  decimals: number;
  holderMinRaw: bigint;
  discountGpuBps: number;
  discountServicesBps: number;
  reportRewardRaw: bigint;
}

export interface PerksConfig {
  token: TokenInfo | null;
  aiPerDay: number;
  aiPerDayHolder: number;
}

export function loadPerksConfig(env: Record<string, string | undefined> = process.env): PerksConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new Error(
      `Invalid configuration:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
    );
  const c = parsed.data;
  if (c.TOKEN_ADDRESS && !c.TOKEN_HOLDER_MIN)
    throw new Error("Invalid configuration:\n  TOKEN_HOLDER_MIN: required with TOKEN_ADDRESS");
  const unit = 10n ** BigInt(c.TOKEN_DECIMALS);
  return {
    token: c.TOKEN_ADDRESS
      ? {
          address: c.TOKEN_ADDRESS.toLowerCase() as `0x${string}`,
          decimals: c.TOKEN_DECIMALS,
          holderMinRaw: BigInt(c.TOKEN_HOLDER_MIN!) * unit,
          discountGpuBps: c.TOKEN_DISCOUNT_GPU_BPS,
          discountServicesBps: c.TOKEN_DISCOUNT_SERVICES_BPS,
          reportRewardRaw: BigInt(c.TOKEN_REPORT_REWARD) * unit,
        }
      : null,
    aiPerDay: c.AI_PER_DAY,
    aiPerDayHolder: Math.max(c.AI_PER_DAY, c.AI_PER_DAY_HOLDER),
  };
}
