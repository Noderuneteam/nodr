/**
 * ETH prices from a Uniswap v3 pool. Whole numbers only: no floating point touches a price that
 * becomes a balance.
 *
 * A tick is an exponent. The pool's price, token1 per token0 in raw units, is 1.0001^tick.
 */

/** The pool accepts ticks up to this size, where the price reaches 2^128. */
export const MAX_TICK = 887_272;

const WEI_PER_ETH = 10n ** 18n;
/** Bits kept behind the point while multiplying. Far more than a price needs. */
const FRACTION = 192n;
const ONE = 1n << FRACTION;

/** 1.0001^exponent with FRACTION bits behind the point, by repeated squaring. */
function priceRatio(exponent: number): bigint {
  let result = ONE;
  let square = (ONE * 10_001n) / 10_000n;
  for (let left = Math.abs(exponent); left > 0; left = Math.floor(left / 2)) {
    if (left % 2 === 1) result = (result * square) >> FRACTION;
    square = (square * square) >> FRACTION;
  }
  return exponent < 0 ? (ONE * ONE) / result : result;
}

/**
 * Micro-dollars for 1 ETH at a tick, for a WETH (18 decimals) and USDG (6 decimals) pool. One raw
 * USDG unit is one micro-dollar, so this is "raw USDG for 10^18 wei". Rounded down.
 */
export function tickToEthPriceMicro(tick: number, wethIsToken0: boolean): bigint {
  if (!Number.isInteger(tick) || Math.abs(tick) > MAX_TICK) throw new Error(`Tick ${tick} out of range`);
  return (priceRatio(wethIsToken0 ? tick : -tick) * WEI_PER_ETH) >> FRACTION;
}

/** The same from the square root of the price that the pool stores (64.96 fixed point). */
export function sqrtPriceToEthPriceMicro(sqrtPriceX96: bigint, wethIsToken0: boolean): bigint {
  if (sqrtPriceX96 <= 0n) throw new Error("sqrt price must be positive");
  const ratio = sqrtPriceX96 * sqrtPriceX96;
  return wethIsToken0 ? (ratio * WEI_PER_ETH) >> 192n : (WEI_PER_ETH << 192n) / ratio;
}
