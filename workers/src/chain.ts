import type { PublicClient } from "viem";
import { chainFor, createPinnedClients, parseRpcUrls } from "@noderune/chain";
import type { BaseConfig } from "@noderune/core";
import { safeErrorText, type Log } from "./runtime.js";

/** On mainnet only blocks posted to the parent chain count: a sequencer reorg cannot undo them. */
export function requireSafeBlocks(config: BaseConfig): void {
  if (config.NODERUNE_NETWORK === "mainnet" && config.WATCHER_FINALITY !== "safe")
    throw new Error("WATCHER_FINALITY must be safe on mainnet");
}

/**
 * One client per RPC that reports the right chain: testnet coins must never count as real money.
 * An RPC that is down now stays out until the next restart, so an unverified one is never used.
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
