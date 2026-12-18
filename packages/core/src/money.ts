/**
 * All internal money is integer micro-dollars (1 USD = 1_000_000 micro) held in bigint.
 * Never use floating point for balances, prices or fees.
 */
export type MicroUsd = bigint;

export const MICRO_PER_USD = 1_000_000n;

/** Parse a decimal USD string such as "12.40" into micro-dollars. Rejects more than 6 decimals. */
export function usd(value: string): MicroUsd {
  const match = /^(-)?(\d+)(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid USD amount: ${value}`);
  const [, sign, whole, frac = ""] = match;
  const micro = BigInt(whole!) * MICRO_PER_USD + BigInt(frac.padEnd(6, "0"));
  return sign ? -micro : micro;
}

/** Format micro-dollars as a fixed 2-decimal USD string (rounded half away from zero). */
export function formatUsd(micro: MicroUsd): string {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const cents = (abs + 5_000n) / 10_000n;
  const text = `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
  return negative && cents > 0n ? `-${text}` : text;
}

/**
 * Convert a USDG raw amount (6 decimals) to micro-dollars.
 * USDG is treated as 1:1 with USD; depeg handling belongs to the risk layer.
 */
export function usdgToMicro(raw: bigint): MicroUsd {
  return raw;
}

/**
 * Convert a wei amount to micro-dollars given the ETH price in micro-dollars per 1 ETH.
 * Rounds down so the user is never credited more than the value received.
 */
export function weiToMicro(wei: bigint, ethPriceMicro: MicroUsd): MicroUsd {
  if (wei < 0n || ethPriceMicro <= 0n) throw new Error("wei and price must be positive");
  return (wei * ethPriceMicro) / 10n ** 18n;
}

/** Apply a discount in basis points (2500 = 25%). Rounds up so the discount never exceeds the rate. */
export function applyDiscountBps(amount: MicroUsd, bps: number): MicroUsd {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error(`Invalid bps: ${bps}`);
  const keep = BigInt(10_000 - bps);
  return (amount * keep + 9_999n) / 10_000n;
}
