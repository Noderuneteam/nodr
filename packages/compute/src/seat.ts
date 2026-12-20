import { ceilDiv } from "./pricing.js";

/** An agent seat: one machine for a week at one price. Opened by COMPUTE_SEATS, closed without it. */
export const SEAT = {
  offerId: "box-2",
  imageId: "agent-wallet",
  seconds: 7 * 86_400,
  priceMicro: 5_000_000n,
  /** Stopped within this time, a seat costs nothing. */
  freeSeconds: 86_400,
  /** We pay the rest of the week ourselves. If the provider asks more than this per hour, none is sold. */
  maxCostPerHourMicro: 100_000n,
} as const;

/** Only to fill the hourly column: a seat is charged by `seatCharge`. */
export const seatPricePerHourMicro = ceilDiv(SEAT.priceMicro * 3600n, BigInt(SEAT.seconds));

/** Ended by the renter, by the end of the week, or because the renter changed what was rented. */
const FULL_PRICE = new Set(["user", "deadline", "tampered"]);

/**
 * Nothing for a seat that ran up to the first day, whatever ended it. After that the full price,
 * or only the part of the week that ran when the end was our side's doing.
 */
export function seatCharge(reason: string, ranSeconds: number, maxSeconds: number, price: bigint): bigint {
  if (ranSeconds <= SEAT.freeSeconds) return 0n;
  if (FULL_PRICE.has(reason)) return price;
  return (price * BigInt(Math.min(ranSeconds, maxSeconds))) / BigInt(maxSeconds);
}
