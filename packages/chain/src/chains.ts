import { defineChain } from "viem";

/** Robinhood Chain (Arbitrum Orbit / Nitro). */
export const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: {
      // Official RPC first: it serves eth_getLogs at the safe block and eth_getBlockReceipts.
      // publicnode refuses logs older than its recent window ("archive requests").
      http: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood-rpc.publicnode.com"],
    },
  },
  blockExplorers: {
    default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" },
  },
  contracts: {
    multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" },
  },
});

export const robinhoodTestnet = defineChain({
  id: 46630,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: { http: ["https://rpc.testnet.chain.robinhood.com"] },
  },
  testnet: true,
});

export type Network = "mainnet" | "testnet";

export function chainFor(network: Network) {
  return network === "mainnet" ? robinhood : robinhoodTestnet;
}
