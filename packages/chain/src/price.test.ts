import { describe, expect, it } from "vitest";
import { MAX_TICK, sqrtPriceToEthPriceMicro, tickToEthPriceMicro } from "./tickmath.js";

describe("ETH price from ticks", () => {
  it("is 1.0001 to the power of the tick", () => {
    expect(tickToEthPriceMicro(0, true)).toBe(10n ** 18n);
    // Rounded down, so never a micro-dollar too much.
    expect(tickToEthPriceMicro(1, true)).toBe(1_000_099_999_999_999_999n);
    expect(tickToEthPriceMicro(2, true)).toBe(1_000_200_009_999_999_999n);
  });

  it("agrees with the square root prices a pool stores for its lowest and highest tick", () => {
    const close = (a: bigint, b: bigint) => (a > b ? a - b : b - a) * 1_000_000_000n <= b;
    const highest = 1461446703485210103287273052203988822378723970342n;
    expect(close(tickToEthPriceMicro(MAX_TICK, true), sqrtPriceToEthPriceMicro(highest, true))).toBe(true);
    expect(close(tickToEthPriceMicro(-MAX_TICK, false), sqrtPriceToEthPriceMicro(4295128739n, false))).toBe(
      true,
    );
  });

  it("rejects ticks outside the valid range", () => {
    expect(() => tickToEthPriceMicro(MAX_TICK + 1, true)).toThrow();
    expect(() => tickToEthPriceMicro(1.5, true)).toThrow();
  });

  it("lands in a plausible range and agrees across token orderings", () => {
    // WETH token0: price = 1.0001^tick * 1e12 USDG per WETH. Tick for ~3000 is ~ -196257.
    const asToken0 = tickToEthPriceMicro(-196_257, true);
    const asToken1 = tickToEthPriceMicro(196_257, false);
    expect(Number(asToken0) / 1e6).toBeGreaterThan(2_900);
    expect(Number(asToken0) / 1e6).toBeLessThan(3_100);
    // Both round down independently; they may differ by rounding only.
    const diff = asToken0 > asToken1 ? asToken0 - asToken1 : asToken1 - asToken0;
    expect(diff).toBeLessThanOrEqual(asToken0 / 1_000_000n);
  });

  it("is monotonic in the right direction for each ordering", () => {
    expect(tickToEthPriceMicro(-196_256, true)).toBeGreaterThan(tickToEthPriceMicro(-196_257, true));
    expect(tickToEthPriceMicro(196_256, false)).toBeGreaterThan(tickToEthPriceMicro(196_257, false));
  });

  it("converts a sqrt price exactly", () => {
    // sqrtPriceX96 = 2^96 means 1 raw USDG per raw WETH: 10^18 micro-dollars per ETH.
    expect(sqrtPriceToEthPriceMicro(1n << 96n, true)).toBe(10n ** 18n);
    expect(sqrtPriceToEthPriceMicro(1n << 96n, false)).toBe(10n ** 18n);
  });
});
