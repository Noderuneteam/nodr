import { z } from "zod";
import { usd } from "@noderune/core";

const money = z.string().regex(/^\d+(\.\d{1,6})?$/, "must be a USD amount");

const schema = z.object({
  /** off: no rentals. mock: in-process fake machines (tests, staging drills). runpod: real machines. */
  COMPUTE_PROVIDER: z.enum(["off", "mock", "runpod"]).default("off"),
  /** admins: only ADMIN_ADDRESSES may rent (staging). all: every signed-in account. */
  COMPUTE_ACCESS: z.enum(["admins", "all"]).default("admins"),
  /** Most provider spend that may be committed at once (sum of the worst case of every open rental). */
  COMPUTE_CAPITAL_USD: money.default("100"),
  /** Provider balance kept untouched on top of the committed spend. */
  COMPUTE_BALANCE_BUFFER_USD: money.default("5"),
  /** Renter price = provider cost x markup, in basis points (13000 = x1.3). */
  COMPUTE_MARKUP_BPS: z.coerce.number().int().min(10_000).max(30_000).default(13_000),
  COMPUTE_MAX_MINUTES: z.coerce.number().int().min(10).max(10_080).default(720),
  /** Longest a rental may run in total, extensions included. */
  COMPUTE_MAX_TOTAL_MINUTES: z.coerce.number().int().min(10).max(10_080).default(1440),
  /** Agent seats sold in total: a week each at a fixed price below cost. 0 closes them. */
  COMPUTE_SEATS: z.coerce.number().int().min(0).max(50).default(0),
  /** Space sold as kept disks in total, in GB. 0 sells none. Disks that exist are kept. */
  COMPUTE_STORAGE_GB: z.coerce.number().int().min(0).max(5000).default(0),
  COMPUTE_DISK_GB: z.coerce.number().int().min(20).max(200).default(50),
  /**
   * Machine name prefix. The orphan sweep terminates every machine with this prefix that has
   * no open rental, so staging and production must use different prefixes on one account.
   */
  COMPUTE_POD_PREFIX: z
    .string()
    .regex(/^[a-z0-9]{2,16}-[a-z0-9]{2,8}-$/, "must look like <name>-<env>-")
    .default("noderune-dev-"),
});

export type ComputeConfig = Omit<
  z.infer<typeof schema>,
  "COMPUTE_CAPITAL_USD" | "COMPUTE_BALANCE_BUFFER_USD"
> & {
  capitalMicro: bigint;
  balanceBufferMicro: bigint;
};

/** Settings shared by the API and the compute worker. Errors name fields, never values. */
export function loadComputeConfig(env: Record<string, string | undefined> = process.env): ComputeConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new Error(
      `Invalid compute configuration: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`,
    );
  const { COMPUTE_CAPITAL_USD, COMPUTE_BALANCE_BUFFER_USD, ...rest } = parsed.data;
  return {
    ...rest,
    capitalMicro: usd(COMPUTE_CAPITAL_USD),
    balanceBufferMicro: usd(COMPUTE_BALANCE_BUFFER_USD),
  };
}
