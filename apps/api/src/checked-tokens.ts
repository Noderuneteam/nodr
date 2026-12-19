import { createHmac, randomBytes } from "node:crypto";
import type { Address } from "viem";
import { addCheckedToken, countTokenCheck, type Db } from "@noderune/db";

const HOUR = 3_600_000;
const MAX_SEEN = 50_000;

/**
 * Notes that a token was checked, for the public list. One visitor counts once an hour per token, so
 * nobody can push a token up by checking it again and again. Who that was is only known here, in
 * memory, as a fingerprint whose key is thrown away every hour.
 */
export function checkedTokens(
  db: Db,
  tokenSymbol: (token: Address) => Promise<string | null>,
  now: () => number = Date.now,
): (visitor: string, contract: Address) => Promise<void> {
  let hour = -1;
  let key = randomBytes(32);
  const seen = new Set<string>();
  return async (visitor, contract) => {
    const current = Math.floor(now() / HOUR);
    if (current !== hour) {
      hour = current;
      key = randomBytes(32);
      seen.clear();
    }
    const mark = createHmac("sha256", key).update(`${visitor} ${contract.toLowerCase()}`).digest("base64");
    if (seen.has(mark) || seen.size >= MAX_SEEN) return;
    seen.add(mark);
    if (await countTokenCheck(db, contract)) return;
    // Some wallets are contracts too. Only a contract that names a token symbol goes on the list.
    const symbol = await tokenSymbol(contract);
    if (symbol) await addCheckedToken(db, contract, symbol);
  };
}
