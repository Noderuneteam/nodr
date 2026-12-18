import { describe, expect, it } from "vitest";
import { applyDiscountBps, formatUsd, usd, weiToMicro } from "./money.js";

describe("money", () => {
  it("parses and formats USD without floating point", () => {
    expect(usd("12.40")).toBe(12_400_000n);
    expect(usd("0.000001")).toBe(1n);
    expect(usd("-3")).toBe(-3_000_000n);
    expect(formatUsd(12_400_000n)).toBe("12.40");
    expect(formatUsd(4_995n)).toBe("0.00");
    expect(formatUsd(5_000n)).toBe("0.01");
    expect(formatUsd(-1_234_567n)).toBe("-1.23");
    expect(formatUsd(-4_999n)).toBe("0.00");
  });

  it("rejects malformed amounts", () => {
    expect(() => usd("1.0000001")).toThrow();
    expect(() => usd("abc")).toThrow();
    expect(() => usd("1e3")).toThrow();
  });

  it("converts wei at a price, rounding down", () => {
    // 0.5 ETH at $3,000.000001 -> $1,500.0000005 -> floor to micro
    expect(weiToMicro(5n * 10n ** 17n, 3_000_000_001n)).toBe(1_500_000_000n);
    expect(() => weiToMicro(1n, 0n)).toThrow();
  });

  it("applies discounts without over-discounting", () => {
    expect(applyDiscountBps(usd("5.70"), 1_000)).toBe(usd("5.13"));
    expect(applyDiscountBps(3n, 2_500)).toBe(3n); // 2.25 rounds up to 3
    expect(() => applyDiscountBps(1n, 10_001)).toThrow();
  });
});
