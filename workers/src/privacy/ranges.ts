import { RangeRefusedError } from "@noderune/privacy";

/**
 * Reads [from, to], in halves when the RPC says the range holds too much. Any other error is
 * thrown: on a rate limit or an outage, halving would only send more requests.
 */
export async function readRange<T>(
  read: (from: bigint, to: bigint) => Promise<T[]>,
  from: bigint,
  to: bigint,
  minWindow: bigint,
): Promise<T[]> {
  try {
    return await read(from, to);
  } catch (err) {
    if (!(err instanceof RangeRefusedError) || to - from + 1n <= minWindow) throw err;
  }
  const mid = from + (to - from) / 2n;
  const older = await readRange(read, from, mid, minWindow);
  return [...older, ...(await readRange(read, mid + 1n, to, minWindow))];
}
