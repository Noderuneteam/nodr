import { big, type Queryable } from "./db.js";

export async function insertPriceSample(
  q: Queryable,
  chainId: number,
  blockNumber: bigint,
  priceMicro: bigint,
): Promise<void> {
  if (priceMicro <= 0n) throw new Error("Price must be positive");
  await q.query(
    "INSERT INTO price_samples (chain_id, block_number, price_micro) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [chainId, big(blockNumber), big(priceMicro)],
  );
}

export async function latestSampleBlock(q: Queryable, chainId: number): Promise<bigint | null> {
  const { rows } = await q.query<{ b: string | null }>(
    "SELECT max(block_number)::text AS b FROM price_samples WHERE chain_id = $1",
    [chainId],
  );
  return rows[0]?.b ? BigInt(rows[0].b) : null;
}

/** The newest price, for display only. Null once it is older than `maxAgeSeconds`. */
export async function latestPrice(
  q: Queryable,
  chainId: number,
  maxAgeSeconds: number,
): Promise<bigint | null> {
  const { rows } = await q.query<{ p: string }>(
    `SELECT price_micro::text AS p FROM price_samples
     WHERE chain_id = $1 AND created_at > now() - make_interval(secs => $2) ORDER BY block_number DESC LIMIT 1`,
    [chainId, maxAgeSeconds],
  );
  return rows[0] ? BigInt(rows[0].p) : null;
}

/**
 * ETH price for a payment made in `block`, from samples the watcher took at the
 * chain head. A payer cannot pick a later, better price:
 * - a recent sample at or before the block is used, or a lower one from the minutes after it:
 *   the payer must not gain from a price that was already falling, now that credit can be
 *   withdrawn in USDG. Payments are credited minutes later, so those samples exist by then;
 *   if none does (the sampler was down), the deposit waits for the next one;
 * - otherwise the lower of the nearest samples before and after is used;
 * - a payment older than every sample uses the first sample only if it is close.
 * Returns null when there is no fair answer yet; the deposit then waits.
 */
export async function priceForBlock(
  q: Queryable,
  chainId: number,
  block: bigint,
  maxGapBlocks: bigint,
): Promise<bigint | null> {
  const [before, after] = await Promise.all([
    q.query<{ b: string; p: string }>(
      `SELECT block_number::text AS b, price_micro::text AS p FROM price_samples
       WHERE chain_id = $1 AND block_number <= $2 ORDER BY block_number DESC LIMIT 1`,
      [chainId, big(block)],
    ),
    q.query<{ b: string; p: string }>(
      `SELECT block_number::text AS b, price_micro::text AS p FROM price_samples
       WHERE chain_id = $1 AND block_number > $2 ORDER BY block_number ASC LIMIT 1`,
      [chainId, big(block)],
    ),
  ]);
  const b = before.rows[0] ? { block: BigInt(before.rows[0].b), price: BigInt(before.rows[0].p) } : null;
  const a = after.rows[0] ? { block: BigInt(after.rows[0].b), price: BigInt(after.rows[0].p) } : null;

  if (b && block - b.block <= maxGapBlocks) {
    if (!a) return null;
    const { rows } = await q.query<{ p: string | null }>(
      "SELECT min(price_micro)::text AS p FROM price_samples WHERE chain_id = $1 AND block_number > $2 AND block_number <= $3",
      [chainId, big(block), big(block + maxGapBlocks)],
    );
    const later = rows[0]?.p ? BigInt(rows[0].p) : a.price;
    return later < b.price ? later : b.price;
  }
  if (b && a) return a.price < b.price ? a.price : b.price;
  if (!b && a && a.block - block <= maxGapBlocks) return a.price;
  return null;
}
