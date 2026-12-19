import { createHmac, randomBytes } from "node:crypto";
import type { Address } from "viem";
import { addCheckedToken, countTokenCheck, type Db } from "@noderune/db";

const HOUR = 3_600_000;
const MAX_PER_VISITOR = 30;
const MAX_SEEN = 50_000;

/**
 * Notes that a token was checked, for the public list. One visitor counts once an hour per token, so
 * nobody can push a token up by checking it again and again, and no more than a few dozen tokens, so
 * nobody can fill the list alone. Who that was is only known here, in memory, as a fingerprint whose
 * key is thrown away every hour.
 */
export function checkedTokens(
  db: Db,
  tokenSymbol: (token: Address) => Promise<string | null>,
  now: () => number = Date.now,
): (visitor: string, contract: Address) => Promise<void> {
  let hour = -1;
  let key = randomBytes(32);
  const seen = new Set<string>();
  const counted = new Map<string, number>();
  return async (visitor, contract) => {
    const current = Math.floor(now() / HOUR);
    if (current !== hour) {
      hour = current;
      key = randomBytes(32);
      seen.clear();
      counted.clear();
    }
    const print = (text: string) => createHmac("sha256", key).update(text).digest("base64");
    const who = print(visitor);
    const mark = print(`${visitor} ${contract.toLowerCase()}`);
    const used = counted.get(who) ?? 0;
    if (seen.has(mark) || used >= MAX_PER_VISITOR || seen.size >= MAX_SEEN) return;
    seen.add(mark);
    counted.set(who, used + 1);
    if (await countTokenCheck(db, contract)) return;
    // Some wallets are contracts too. Only a contract that names a token symbol goes on the list.
    const symbol = await tokenSymbol(contract);
    if (symbol) await addCheckedToken(db, contract, symbol);
  };
}
