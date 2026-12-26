import type { PublicClient } from "viem";
import { chainFor, createPinnedClients, MAINNET, parseRpcUrls } from "@noderune/chain";
import type { BaseConfig } from "@noderune/core";
import { safeErrorText, type Log } from "./runtime.js";

/** Any contract will do: it only keeps the answer small. */
const MULTICALL = MAINNET.multicall3;

/** On mainnet only blocks posted to the parent chain count: a sequencer reorg cannot undo them. */
export function requireSafeBlocks(config: BaseConfig): void {
  if (config.NODERUNE_NETWORK === "mainnet" && config.WATCHER_FINALITY !== "safe")
    throw new Error("WATCHER_FINALITY must be safe on mainnet");
}

/** A provider that sells past blocks separately says so. A rate limit or an outage reads differently. */
const NO_HISTORY = /archive|personal token|upgrade your plan/i;

/** Every worker here reads the logs of settled blocks. A provider that refuses those can only fail later. */
async function refusesHistory(client: PublicClient): Promise<boolean> {
  try {
    const { number } = await client.getBlock({ blockTag: "safe" });
    if (number !== null) await client.getLogs({ address: MULTICALL, fromBlock: number, toBlock: number });
    return false;
  } catch (err) {
    return NO_HISTORY.test(`${(err as { details?: string }).details ?? ""} ${(err as Error).message}`);
  }
}

/**
 * One client per RPC that reports the right chain: testnet coins must never count as real money.
 * An RPC that is down now stays out until the next restart, so an unverified one is never used.
 * One that does not serve past logs stays out too: switching to it would only waste a pass.
 */
export async function verifiedClients(config: BaseConfig, log: Log): Promise<PublicClient[]> {
  const clients = createPinnedClients(config.NODERUNE_NETWORK, parseRpcUrls(config.RPC_URLS));
  const expected = chainFor(config.NODERUNE_NETWORK).id;
  const verified: PublicClient[] = [];
  for (const [i, client] of clients.entries()) {
    let reported: number;
    try {
      reported = await client.getChainId();
    } catch (err) {
      log("rpc.unreachable", { rpc: i + 1, error: safeErrorText(err) });
      continue;
    }
    if (reported !== expected)
      throw new Error(`RPC #${i + 1} reports chain ${reported}, expected ${expected}`);
    if (await refusesHistory(client)) {
      log("rpc.no_history", { rpc: i + 1 });
      continue;
    }
    verified.push(client);
  }
  if (verified.length === 0)
    throw new Error("No RPC could be verified; exiting so the supervisor restarts it");
  if (verified.length < clients.length)
    log("rpc.degraded", { verified: verified.length, configured: clients.length });
  return verified;
}

/** Highest block that counts as settled, as this one client sees it. */
export async function settledBlock(
  client: PublicClient,
  o: { confirmations: number; finality: "safe" | "latest" },
): Promise<bigint> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  let target = head - BigInt(o.confirmations);
  if (o.finality === "safe") {
    const safe = await client.getBlock({ blockTag: "safe" });
    if (safe.number === null) throw new Error("Provider returned a safe block without a number");
    if (safe.number < target) target = safe.number;
  }
  return target < 0n ? 0n : target;
}
