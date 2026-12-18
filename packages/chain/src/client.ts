import { createPublicClient, fallback, http, type PublicClient } from "viem";
import { chainFor, type Network } from "./chains.js";

/**
 * Public client with ordered RPC fallback. Each transport retries briefly before
 * the next URL is tried; ranking is off so the order stays predictable.
 */
export function createChainClient(network: Network, rpcUrls?: string[]): PublicClient {
  const chain = chainFor(network);
  const urls = rpcUrls && rpcUrls.length > 0 ? rpcUrls : [...chain.rpcUrls.default.http];
  return createPublicClient({
    chain,
    transport: fallback(
      urls.map((url) => http(url, { retryCount: 2, retryDelay: 300, timeout: 15_000 })),
      { rank: false },
    ),
  }) as PublicClient;
}

export function parseRpcUrls(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * One client per RPC URL, with no fallback between them. Use when several calls
 * must see the same chain view, such as "head block" followed by "logs up to
 * head": with a fallback transport, the second call could hit a provider that is
 * further behind and silently return fewer logs.
 */
export function createPinnedClients(network: Network, rpcUrls?: string[]): PublicClient[] {
  const chain = chainFor(network);
  const urls = rpcUrls && rpcUrls.length > 0 ? rpcUrls : [...chain.rpcUrls.default.http];
  return urls.map(
    (url) =>
      createPublicClient({
        chain,
        transport: http(url, { retryCount: 2, retryDelay: 300, timeout: 15_000 }),
      }) as PublicClient,
  );
}
