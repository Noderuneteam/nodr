import { isAddressEqual, type Address, type PublicClient } from "viem";
import { uniswapV3PoolAbi } from "./abi.js";
import { sqrtPriceToEthPriceMicro, tickToEthPriceMicro } from "./tickmath.js";

export interface EthPrice {
  /** Micro-dollars per 1 ETH (USDG treated as 1 USD). */
  micro: bigint;
  twapTick: number;
  spotTick: number;
  blockNumber: bigint;
}

export class PriceDeviationError extends Error {}
export class PriceOutOfBoundsError extends Error {}
export class PricePoolMismatchError extends Error {}

/** Plausible ETH price range in micro-dollars. Outside it, refuse rather than credit. */
export const DEFAULT_PRICE_BOUNDS = { minMicro: 100_000_000n, maxMicro: 1_000_000_000_000n } as const;

/**
 * ETH price from the WETH/USDG Uniswap v3 pool at `blockNumber`: the lower of the
 * TWAP over `twapSeconds` and the spot price, so a payer can never be credited
 * above what ETH is trading at. Refuses to answer if spot and TWAP are
 * `maxDeviationTicks` or more apart (1 tick is about 1 bp), the usual sign of a
 * manipulated pool, or if the price is outside plausible bounds.
 */
export async function getEthPriceMicro(
  client: PublicClient,
  opts: {
    pool: Address;
    weth: Address;
    usdg: Address;
    blockNumber: bigint;
    twapSeconds?: number;
    maxDeviationTicks?: number;
    bounds?: { minMicro: bigint; maxMicro: bigint };
  },
): Promise<EthPrice> {
  const twapSeconds = opts.twapSeconds ?? 300;
  const maxDeviationTicks = opts.maxDeviationTicks ?? 200;
  const at = { blockNumber: opts.blockNumber } as const;

  const [token0, token1, slot0, observed] = await Promise.all([
    client.readContract({ address: opts.pool, abi: uniswapV3PoolAbi, functionName: "token0", ...at }),
    client.readContract({ address: opts.pool, abi: uniswapV3PoolAbi, functionName: "token1", ...at }),
    client.readContract({ address: opts.pool, abi: uniswapV3PoolAbi, functionName: "slot0", ...at }),
    client.readContract({
      address: opts.pool,
      abi: uniswapV3PoolAbi,
      functionName: "observe",
      args: [[twapSeconds, 0]],
      ...at,
    }),
  ]);

  const wethIsToken0 = isAddressEqual(token0, opts.weth) && isAddressEqual(token1, opts.usdg);
  const wethIsToken1 = isAddressEqual(token1, opts.weth) && isAddressEqual(token0, opts.usdg);
  if (!wethIsToken0 && !wethIsToken1) throw new PricePoolMismatchError(`Pool ${opts.pool} is not WETH/USDG`);

  const [cumulatives] = observed;
  const delta = cumulatives[1]! - cumulatives[0]!;
  const secs = BigInt(twapSeconds);
  // Round the mean tick so the ETH price always rounds down (never over-credit):
  // price rises with the tick when WETH is token0, and falls with it otherwise.
  const floor = delta / secs - (delta < 0n && delta % secs !== 0n ? 1n : 0n);
  const ceil = delta / secs + (delta > 0n && delta % secs !== 0n ? 1n : 0n);
  const twapTick = Number(wethIsToken0 ? floor : ceil);
  const spotTick = slot0[1];

  if (Math.abs(spotTick - twapTick) >= maxDeviationTicks) {
    throw new PriceDeviationError(
      `Spot tick ${spotTick} is ${maxDeviationTicks} or more ticks from TWAP tick ${twapTick}`,
    );
  }

  const twapMicro = tickToEthPriceMicro(twapTick, wethIsToken0);
  const spotMicro = sqrtPriceToEthPriceMicro(slot0[0], wethIsToken0);
  const micro = spotMicro < twapMicro ? spotMicro : twapMicro;
  const bounds = opts.bounds ?? DEFAULT_PRICE_BOUNDS;
  if (micro < bounds.minMicro || micro > bounds.maxMicro) {
    throw new PriceOutOfBoundsError(`ETH price ${micro} micro-USD is outside the allowed range`);
  }
  return {
    micro,
    twapTick,
    spotTick,
    blockNumber: opts.blockNumber,
  };
}

/**
 * Startup check for the price pool. observe() reverts with "OLD" when the pool
 * cannot cover the TWAP window, and a pool records at most one observation per
 * second, so it needs a cardinality of at least the window in seconds to stay
 * usable while someone swaps every second. Anyone may raise it on-chain with
 * increaseObservationCardinalityNext().
 */
export async function checkPricePool(
  client: PublicClient,
  opts: { pool: Address; weth: Address; usdg: Address; twapSeconds?: number },
): Promise<{ ok: boolean; cardinality: number; required: number; problem?: string }> {
  const required = opts.twapSeconds ?? 300;
  const [token0, token1, slot0] = await Promise.all([
    client.readContract({ address: opts.pool, abi: uniswapV3PoolAbi, functionName: "token0" }),
    client.readContract({ address: opts.pool, abi: uniswapV3PoolAbi, functionName: "token1" }),
    client.readContract({ address: opts.pool, abi: uniswapV3PoolAbi, functionName: "slot0" }),
  ]);
  const pair =
    (isAddressEqual(token0, opts.weth) && isAddressEqual(token1, opts.usdg)) ||
    (isAddressEqual(token1, opts.weth) && isAddressEqual(token0, opts.usdg));
  const cardinality = Number(slot0[3]);
  if (!pair) return { ok: false, cardinality, required, problem: "pool is not WETH/USDG" };
  if (cardinality < required) {
    return {
      ok: false,
      cardinality,
      required,
      problem: `observation cardinality ${cardinality} < ${required}`,
    };
  }
  return { ok: true, cardinality, required };
}
