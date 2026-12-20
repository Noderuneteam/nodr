/** Kept disks: what we sell and at what price. */
export const DISK = {
  minGb: 10,
  maxGb: 200,
  perAccount: 2,
  /** $0.12 per GB for 30 days. The provider takes $0.09 a month. */
  pricePerGbDayMicro: 4_000n,
  /** An unpaid disk is kept this long before it is removed. */
  graceDays: 3,
} as const;

/** The provider's $0.09 per GB a month, per day and rounded up. */
const COST_PER_GB_DAY_MICRO = 3_000n;
/** Days of storage that must stay in the provider balance: without balance the provider removes disks. */
const DAYS_KEPT_BACK = 14n;

export const diskPricePerDayMicro = (sizeGb: number): bigint => BigInt(sizeGb) * DISK.pricePerGbDayMicro;

/** Provider balance that machines may not use, so that no disk is lost. */
export const storageReserveMicro = (storedGb: number): bigint =>
  BigInt(storedGb) * COST_PER_GB_DAY_MICRO * DAYS_KEPT_BACK;
