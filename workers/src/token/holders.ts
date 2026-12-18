import type { TokenInfo } from "@noderune/core";
import {
  accountsToSample,
  grantReportRewards,
  recordHolderSample,
  secondsSinceLastSample,
  takeLease,
  type Db,
} from "@noderune/db";

export interface HolderDeps {
  db: Db;
  token: TokenInfo;
  /** The block every balance of one run is read at: the same tokens must not count in two wallets. */
  head(): Promise<bigint>;
  /** Balances in the order asked for, at that block. Throws if any is missing. */
  balances(addresses: string[], block: bigint): Promise<bigint[]>;
  /** Names this process. A second copy does not sample. */
  holder?: string;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

const CHUNK = 400;
const SELF = crypto.randomUUID();

/** Between 40 and 80 minutes after the last one: nobody can know when to hold tokens for a moment. */
export const nextGapSeconds = (random: () => number = Math.random) => 2_400 + Math.floor(random() * 2_400);

/**
 * Sample every signed-in wallet if it is time. A run is stored only when every balance was read:
 * a half-read one would count the missing accounts as empty.
 */
export async function sampleHolders(d: HolderDeps, gapSeconds: number): Promise<boolean> {
  const since = await secondsSinceLastSample(d.db, d.token.address);
  if (since !== null && since < gapSeconds) return false;
  if (!(await takeLease(d.db, `holders:${d.token.address.toLowerCase()}`, d.holder ?? SELF, 900)))
    return false;
  const accounts = await accountsToSample(d.db);
  const block = await d.head();
  const out: { accountId: string; balanceRaw: bigint }[] = [];
  for (let i = 0; i < accounts.length; i += CHUNK) {
    const part = accounts.slice(i, i + CHUNK);
    const balances = await d.balances(
      part.map((a) => a.address),
      block,
    );
    if (balances.length !== part.length) throw new Error("Balance answer does not match the question");
    part.forEach((a, j) => out.push({ accountId: a.id, balanceRaw: balances[j]! }));
  }
  await recordHolderSample(d.db, d.token.address, out);
  const rewards = await grantReportRewards(d.db, d.token.address, d.token.reportRewardRaw);
  d.log?.("holders.sampled", { accounts: accounts.length, rewards });
  return true;
}
