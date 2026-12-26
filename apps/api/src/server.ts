import { serve } from "@hono/node-server";
import { parseAbi, verifyMessage, type Address } from "viem";
import { getConnInfo } from "@hono/node-server/conninfo";
import {
  chainFor,
  createChainClient,
  createPinnedClients,
  eip3009Abi,
  findPaymentsAfter,
  findUnconfirmedPayments,
  paymentReceiverAbi,
  parseRpcUrls,
  simulateAuthorization,
} from "@noderune/chain";
import { loadPerksConfig, safeErrorText } from "@noderune/core";
import { createPgDb, listedAddresses, listedDomain, releaseStaleAiCalls } from "@noderune/db";
import { simulateWithRpc } from "@noderune/security";
import {
  collectActivity,
  createPacer,
  ERC6538_REGISTRY,
  registryAbi,
  SCHEME_ID,
  viemLogReader,
} from "@noderune/privacy";
import { loadAiProvider } from "@noderune/ai";
import { STALE_AI_CALL_SECONDS } from "./ai-api-routes.js";
import { createApp } from "./app.js";
import { loadComputeConfig } from "@noderune/compute";
import { loadApiConfig } from "./config.js";
import { loadGuard } from "./guard.js";
import { KnownSites } from "./known-sites.js";
import { tokenReads } from "./token-reads.js";

const uiMultiplierAbi = parseAbi(["function uiMultiplier() view returns (uint256)"]);
const symbolAbi = parseAbi(["function symbol() view returns (string)"]);

function log(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), service: "api", event, ...data }));
}

async function main(): Promise<void> {
  const config = loadApiConfig();
  const chain = chainFor(config.NODERUNE_NETWORK);
  const client = createChainClient(config.NODERUNE_NETWORK, parseRpcUrls(config.RPC_URLS));
  // Signature checks for smart wallets and top-up dry runs read chain state: wrong chain, wrong answers.
  const reported = await client.getChainId();
  if (reported !== chain.id) throw new Error(`RPC reports chain ${reported}, expected ${chain.id}`);
  if (!config.TRUST_PROXY) {
    log("config.warning", {
      message: "TRUST_PROXY is false: behind a proxy every client shares one rate-limit bucket",
    });
  }
  const db = createPgDb(config.DATABASE_URL);
  const ai = loadAiProvider(process.env, log);
  // Wide log reads are rate-limited per IP (~1/s measured) and the payments watcher shares the
  // IP: footprint jobs take at most one every 2 s, leaving the rest for payments.
  // Only the first RPC: a backup that refuses past blocks would hide that the first one only wanted a
  // smaller range, and the report would fail instead of being read in halves.
  const [history] = createPinnedClients(config.NODERUNE_NETWORK, parseRpcUrls(config.RPC_URLS));
  const wideReads = createPacer(2_000);
  const footprintReader = viemLogReader(history!, wideReads);
  log(ai ? "ai.ready" : "ai.disabled", ai ? { provider: ai.label, tier: ai.tier } : {});

  const guard = loadGuard(client);
  log(
    guard ? "guard.ready" : "guard.disabled",
    guard ? { address: guard.address, factory: guard.factory } : {},
  );

  const knownSites = KnownSites.shipped();
  const app = createApp({
    db,
    config,
    chainId: chain.id,
    // A plain key is checked here (ecrecover). Anything else may be a smart wallet (ERC-1271, or ERC-6492
    // before deployment), and for those the RPC's answer is believed. Owners never get this far (see createApp).
    verifySiwe: async (address, message, signature) => {
      if (signature.length === 132) {
        try {
          if (await verifyMessage({ address, message, signature })) return true;
        } catch {
          // Not a valid 65-byte ECDSA signature; may still be a contract-wallet signature.
        }
      }
      return client.verifyMessage({ address, message, signature });
    },
    // The receiver is a fine caller for a dry run: transferWithAuthorization is permissionless.
    simulateAuthorization: (a) =>
      simulateAuthorization(client, config.USDG_ADDRESS, a, config.PAYMENT_RECEIVER_ADDRESS),
    ownWallets: async () => {
      const read = async (address: Address) => {
        const [wei, usdgMicro] = await Promise.all([
          client.getBalance({ address }),
          client.readContract({
            address: config.USDG_ADDRESS,
            abi: eip3009Abi,
            functionName: "balanceOf",
            args: [address],
          }),
        ]);
        return { address, wei, usdgMicro };
      };
      const [owner, contract, payout, settler] = await Promise.all([
        client.readContract({
          address: config.PAYMENT_RECEIVER_ADDRESS,
          abi: paymentReceiverAbi,
          functionName: "owner",
        }),
        read(config.PAYMENT_RECEIVER_ADDRESS),
        config.PAYOUT_ADDRESS ? read(config.PAYOUT_ADDRESS) : null,
        config.SETTLER_ADDRESS ? read(config.SETTLER_ADDRESS) : null,
      ]);
      return { owner, contract, payout, settler };
    },
    incoming: async (after) => {
      const payments = await findPaymentsAfter(client, {
        receiver: config.PAYMENT_RECEIVER_ADDRESS,
        usdg: config.USDG_ADDRESS,
        after,
        maxBlocks: 20_000n,
      });
      const sum = (asset: "ETH" | "USDG") =>
        payments.reduce((n, p) => (p.asset === asset ? n + p.amountRaw : n), 0n);
      return { wei: sum("ETH"), usdgMicro: sum("USDG") };
    },
    findUnconfirmedPayments: (payer) =>
      findUnconfirmedPayments(client, {
        receiver: config.PAYMENT_RECEIVER_ADDRESS,
        usdg: config.USDG_ADDRESS,
        payer,
        maxLookbackBlocks: 20_000n,
      }),
    security: {
      chain: {
        chainId: chain.id,
        getCode: (address) => client.getCode({ address }),
        simulate: (call) => simulateWithRpc(client, call),
        // ERC-8056 display multiplier (tokenized stocks). Display only: any failure means "none".
        uiMultiplier: async (token) => {
          try {
            return await client.readContract({
              address: token,
              abi: uiMultiplierAbi,
              functionName: "uiMultiplier",
            });
          } catch {
            return null;
          }
        },
      },
      threats: { listedAddresses: (addresses) => listedAddresses(db, addresses) },
      listedDomain: (domain) => listedDomain(db, domain),
      knownSites,
      tokenSymbol: (contract) =>
        client.readContract({ address: contract, abi: symbolAbi, functionName: "symbol" }).catch(() => null),
      delegateAllowlist: config.SECURITY_DELEGATE_ALLOWLIST,
    },
    permissions: {
      call: async (to, data) => (await client.call({ to, data })).data ?? "0x",
      getCode: (address) => client.getCode({ address }),
      blockTime: async (block) => Number((await client.getBlock({ blockNumber: block })).timestamp),
    },
    // A share of its own, or token checks could keep footprints waiting.
    tokenCheck: tokenReads(client, history!, createPacer(3_000)),
    ...(guard ? { guard } : {}),
    ...(ai ? { ai } : {}),
    compute: loadComputeConfig(),
    perks: loadPerksConfig(),
    privacy: {
      readMetaAddress: (registrant) =>
        client.readContract({
          address: ERC6538_REGISTRY,
          abi: registryAbi,
          functionName: "stealthMetaAddressOf",
          args: [registrant, SCHEME_ID],
        }),
      // USDG and WETH carry most value on the chain; plain ETH moves are not in logs (coverage says so).
      activity: (address) =>
        collectActivity(footprintReader, address, {
          tokens: [config.USDG_ADDRESS, config.WETH_ADDRESS],
          fromBlock: 0n,
          maxCalls: 100,
          maxEvents: 2_000,
          concurrency: 1,
          deadlineMs: 240_000,
        }),
      sentCount: (address) => client.getTransactionCount({ address }),
      blockTime: async (block) => Number((await client.getBlock({ blockNumber: block })).timestamp),
    },
    peerAddress: (c) => {
      try {
        return getConnInfo(c).remote.address;
      } catch {
        return undefined;
      }
    },
    log,
  });

  // Verify the enclave now, so the first user does not wait for it.
  void ai?.attestation?.().catch(() => {});

  const server = serve({ fetch: app.fetch, hostname: config.API_HOST, port: config.API_PORT }, (info) =>
    log("listening", { host: info.address, port: info.port }),
  );
  knownSites.start((err) => log("known_sites_not_refreshed", { error: safeErrorText(err) }));
  const sweep = () =>
    releaseStaleAiCalls(db, STALE_AI_CALL_SECONDS).then(
      (n) => n > 0 && log("ai_api.released", { calls: n }),
      (err) => log("ai_api.not_released", { error: safeErrorText(err) }),
    );
  void sweep();
  const sweeping = setInterval(() => void sweep(), 5 * 60_000);
  const shutdown = () => {
    log("stop");
    clearInterval(sweeping);
    server.close(() => void db.close().then(() => process.exit(0)));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(safeErrorText(err));
  process.exit(1);
});
