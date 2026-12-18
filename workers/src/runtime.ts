import { formatEther, parseEther } from "viem";

export type Log = (event: string, data?: Record<string, unknown>) => void;

/** One JSON line per event. Callers pass only non-secret fields. */
export function createLogger(service: string): Log {
  return (event, data = {}) => {
    console.log(JSON.stringify({ t: new Date().toISOString(), service, event, ...data }));
  };
}

/** Sleep that wakes early once `shouldStop` turns true, so shutdown stays quick. */
export async function sleep(ms: number, shouldStop: () => boolean = () => false): Promise<void> {
  const step = 250;
  for (let waited = 0; waited < ms && !shouldStop(); waited += step) {
    await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)));
  }
}

const LOW_GAS_BALANCE = parseEther("0.002");

/** Warns every ten minutes while a wallet that pays for gas is almost empty. */
export function createGasCheck(balance: () => Promise<bigint>, log: Log): () => Promise<void> {
  let checkedAt = 0;
  return async () => {
    if (Date.now() - checkedAt <= 10 * 60_000) return;
    checkedAt = Date.now();
    const left = await balance();
    if (left < LOW_GAS_BALANCE) log("gas.low", { balanceEth: formatEther(left) });
  };
}

export { safeErrorText } from "@noderune/core";
