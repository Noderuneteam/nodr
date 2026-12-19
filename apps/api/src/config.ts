import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";
import { loadBaseConfig, usd, type BaseConfig } from "@noderune/core";

const optionalAddress = z
  .string()
  .default("")
  .refine((v) => v === "" || isAddress(v), "not an address, or a letter in it is wrong")
  .transform((v): Address | null => (v === "" ? null : getAddress(v)));

const addressList = z
  .string()
  .default("")
  .transform((v, ctx): Address[] => {
    const items = v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const wrong = items.find((s) => !isAddress(s));
    if (wrong)
      ctx.addIssue({ code: "custom", message: `not an address, or a letter in it is wrong: ${wrong}` });
    return wrong ? [] : items.map((s) => getAddress(s));
  });

const schema = z.object({
  /** Browser origin of the web app, e.g. https://app.example.com. Used for CORS, CSRF and SIWE. */
  APP_ORIGIN: z
    .string()
    .url()
    .refine(
      (v) => new URL(v).origin === v,
      "must be a bare origin: scheme://host[:port], no path or trailing slash",
    ),
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(8810),
  /** Only enable behind a reverse proxy that overwrites X-Forwarded-For. */
  TRUST_PROXY: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .default(24 * 7),
  /** Comma-separated EIP-7702 delegate contracts treated as known smart-account code. */
  SECURITY_DELEGATE_ALLOWLIST: addressList,
  /** Comma-separated wallets that open the owner's page: withdrawals, reports, labels and token records. */
  ADMIN_ADDRESSES: addressList,
  /** Admins sign in again after this long, even though their session lasts longer everywhere else. */
  ADMIN_SESSION_HOURS: z.coerce.number().int().min(1).max(48).default(12),
  /** Our own wallets, by their public address. Only shown on the owner's page. */
  PAYOUT_ADDRESS: optionalAddress,
  SETTLER_ADDRESS: optionalAddress,
  /**
   * Opens top-ups and withdrawals together, so nobody can pay in what they cannot take out.
   * Only turn it on where PAYMENT_RECEIVER_ADDRESS is ours and the payout worker runs.
   */
  PAYMENTS: z.enum(["off", "on"]).default("off"),
  WITHDRAW_MIN_USD: z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/)
    .default("1"),
  /** Paid without an admin, per account in 24 hours. Anything above waits for one. */
  WITHDRAW_AUTO_USD: z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/)
    .default("500"),
  /** The paid AI API. Needs an attested AI provider whose terms allow passing its answers on to customers. */
  AI_API: z.enum(["off", "on"]).default("off"),
  /** Its price = what the gateway charges us x markup, in basis points (12500 = x1.25). */
  AI_API_MARKUP_BPS: z.coerce.number().int().min(10_000).max(30_000).default(12_500),
  /** All accounts together, per day. Keeps a mistake or a stolen key from emptying our credit at the gateway. */
  AI_API_DAILY_USD: z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/)
    .default("25"),
  MAX_TOPUP_USD: z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/)
    .default("10000"),
});

export type ApiConfig = BaseConfig &
  z.infer<typeof schema> & {
    minTopupMicro: bigint;
    maxTopupMicro: bigint;
    withdrawMinMicro: bigint;
    withdrawAutoMicro: bigint;
    aiApiDailyMicro: bigint;
  };

export function loadApiConfig(env: Record<string, string | undefined> = process.env): ApiConfig {
  const base = loadBaseConfig(env);
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const minTopupMicro = usd(base.MIN_TOPUP_USD);
  const maxTopupMicro = usd(parsed.data.MAX_TOPUP_USD);
  if (minTopupMicro <= 0n || maxTopupMicro < minTopupMicro) {
    throw new Error("Invalid configuration:\n  MIN_TOPUP_USD/MAX_TOPUP_USD: need 0 < min <= max");
  }
  // Otherwise the smallest top-up could not be withdrawn again.
  const withdrawMinMicro = usd(parsed.data.WITHDRAW_MIN_USD);
  if (withdrawMinMicro > minTopupMicro)
    throw new Error("Invalid configuration:\n  WITHDRAW_MIN_USD: must not be above MIN_TOPUP_USD");
  return {
    ...base,
    ...parsed.data,
    minTopupMicro,
    maxTopupMicro,
    withdrawMinMicro,
    withdrawAutoMicro: usd(parsed.data.WITHDRAW_AUTO_USD),
    aiApiDailyMicro: usd(parsed.data.AI_API_DAILY_USD),
  };
}
