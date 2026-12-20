/**
 * The real API for working on the website: in-memory database, pretend chain, AI and machines.
 *   tsx scripts/dev-api.ts            API on 127.0.0.1:8810, controls on 127.0.0.1:8811
 * Nothing here touches a network or real money. Never use it for anything but development.
 */
import { createServer } from "node:http";
import { serve } from "@hono/node-server";
import { getAddress, verifyMessage, type Address, type Hex } from "viem";
import { createApp } from "../apps/api/src/app.js";
import { loadApiConfig } from "../apps/api/src/config.js";
import { createMockProvider, loadComputeConfig } from "@noderune/compute";
import { loadPerksConfig } from "@noderune/core";
import {
  advanceCursor,
  ensureAccount,
  insertPriceSample,
  listedAddresses,
  listedDomain,
  paymentCursorName,
  recordDeposit,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import type { SeenPayment } from "@noderune/chain";
import { payoutTick, type PayoutChain } from "../workers/src/payments/payout.js";
import { tickDisks } from "../workers/src/compute/disks.js";
import { refreshOffers, tickCompute } from "../workers/src/compute/worker.js";

const ORIGIN = process.env.APP_ORIGIN ?? "http://127.0.0.1:5173";
const db = await createTestDb();
await advanceCursor(db, paymentCursorName(4663, "0x19f300DC56414F80A57d1a3822d382a27536d46e"), 100n);
const seen = new Map<string, SeenPayment[]>();
const registry = new Map<string, Hex>();

const compute = loadComputeConfig({
  COMPUTE_PROVIDER: "mock",
  COMPUTE_ACCESS: "all",
  COMPUTE_POD_PREFIX: "noderune-dev-",
  COMPUTE_SEATS: "10",
  COMPUTE_STORAGE_GB: "1000",
  COMPUTE_MAX_MINUTES: "10080",
  COMPUTE_MAX_TOTAL_MINUTES: "10080",
  COMPUTE_CAPITAL_USD: "1000",
});
const machines = {
  db,
  provider: createMockProvider(),
  config: compute,
};
await refreshOffers(machines);

const app = createApp({
  db,
  config: loadApiConfig({
    NODERUNE_NETWORK: "mainnet",
    DATABASE_URL: "postgres://unused",
    PAYMENT_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
    APP_ORIGIN: ORIGIN,
    PAYMENTS: process.env.PAYMENTS ?? "on",
    WITHDRAW_AUTO_USD: "50",
    AI_API: process.env.AI_API ?? "on",
    // Two well-known test wallets (the first accounts of every local chain). The second one owns the contract.
    ADMIN_ADDRESSES: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266,0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  }),
  incoming: async () => ({ wei: 0n, usdgMicro: 7_000_000n }),
  ownWallets: async () => ({
    owner: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    contract: {
      address: "0x19f300DC56414F80A57d1a3822d382a27536d46e",
      wei: 10n ** 16n,
      usdgMicro: 3_000_000_000n,
    },
    payout: {
      address: "0x11B96bFA4Bdf4d8BFFfbe1845CDdE34e8eE95998",
      wei: 3n * 10n ** 15n,
      usdgMicro: 60_000_000n,
    },
    settler: { address: "0x8888888888888888888888888888888888888888", wei: 2n * 10n ** 15n, usdgMicro: 0n },
  }),
  chainId: 4663,
  verifySiwe: (address, message, signature) => verifyMessage({ address, message, signature }),
  simulateAuthorization: async () => null,
  findUnconfirmedPayments: async (payer) => ({
    payments: seen.get(payer.toLowerCase()) ?? [],
    safeBlock: 100n,
    headBlock: 200n,
  }),
  compute,
  perks: loadPerksConfig({
    TOKEN_ADDRESS: "0x3ECDEF9c4F54064Dcad8eFE55c5F06ac6130fa4A",
    TOKEN_HOLDER_MIN: "1000000",
  }),
  security: {
    chain: {
      chainId: 4663,
      getCode: async (a) => (a.toLowerCase().startsWith("0x70") ? "0x6080" : "0x"),
      simulate: async () => ({ ok: true, changes: [], approvals: [], recipients: [] }),
    },
    threats: { listedAddresses: (a) => listedAddresses(db, a) },
    listedDomain: (d) => listedDomain(db, d),
    delegateAllowlist: [],
    tokenSymbol: async (a) => (a.endsWith("1") ? "Visit evil.example" : "PRETEND"),
  },
  ai: {
    label: "pretend model",
    tier: "tee",
    relay: async (body) => {
      const usage = { prompt_tokens: 1_200, completion_tokens: 800 };
      const message = { role: "assistant", content: "Hello from a pretend model." };
      return body["stream"]
        ? `data: ${JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`
        : JSON.stringify({ choices: [{ index: 0, message, finish_reason: "stop" }], usage });
    },
    complete: async (messages) => {
      const asksForRisk = JSON.stringify(messages).includes("assess messages");
      return JSON.stringify(
        asksForRisk
          ? {
              risk: "dangerous",
              summary: "Someone pretends to be wallet support and wants you to hurry.",
              points: ["Real support never writes first.", "The link is not the wallet’s own site."],
            }
          : {
              summary: "This gives a stranger full use of your USDG.",
              points: ["The limit is unlimited.", "It stays open until you revoke it."],
              advice: "Reject it in your wallet.",
            },
      );
    },
  },
  privacy: {
    readMetaAddress: async (a) => registry.get(a.toLowerCase()) ?? "0x",
    sentCount: async () => 41,
    blockTime: async (b) => 1_790_000_000 + Number(b),
    activity: async (a) => ({
      events: [
        {
          token: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
          from: "0x2222222222222222222222222222222222222222",
          to: a,
          value: 5n,
          blockNumber: 1n,
          logIndex: 0,
          txHash: `0x${"01".repeat(32)}`,
        },
      ],
      sentCount: 41,
      coverage: {
        tokens: ["0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"],
        fromBlock: 0n,
        toBlock: 200n,
        complete: true,
        nativeTransfers: false,
      },
    }),
  },
});

/** Pays at once; blocks are final at once. */
const paid = new Map<string, Address>();
const chain: PayoutChain = {
  payer: "0x9999999999999999999999999999999999999999",
  float: async () => 10n ** 12n,
  transferState: async (_payer, nonce) => ({
    landed: paid.has(nonce),
    finalTime: BigInt(Math.floor(Date.now() / 1000)),
    headTime: BigInt(Math.floor(Date.now() / 1000)),
    used: paid.has(nonce),
  }),
  sign: async (a) => ({ ...a, signature: "0x11" }),
  simulate: async () => null,
  prepare: async (a) => ({ hash: `0x${"ab".repeat(32)}`, raw: `${a.nonce}${a.to.slice(2)}` }),
  broadcast: async (raw) => void paid.set(raw.slice(0, 66), `0x${raw.slice(66)}`),
  gasPriceAcceptable: async () => true,
  now: async () => BigInt(Math.floor(Date.now() / 1000)),
};

let block = 1_000n;
// Bodies come from our own browser tests and have whatever shape the control needs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const controls: Record<string, (b: any) => Promise<unknown>> = {
  async deposit({ address, usd, asset = "USDG" }) {
    const usdMicro = BigInt(Math.round(usd * 1e6));
    seen.delete(address.toLowerCase());
    return recordDeposit(db, {
      chainId: 4663,
      txHash: `0x${(++block).toString(16).padStart(64, "0")}`,
      logIndex: 0,
      blockNumber: block,
      asset,
      payer: address,
      amountRaw: usdMicro,
      usdMicro,
    });
  },
  async seen({ address, asset = "USDG", raw }) {
    seen.set(address.toLowerCase(), [
      {
        asset,
        txHash: `0x${(++block).toString(16).padStart(64, "0")}`,
        logIndex: 0,
        blockNumber: block,
        amountRaw: BigInt(raw),
      },
    ]);
  },
  price: ({ usd }) => insertPriceSample(db, 4663, ++block, BigInt(Math.round(usd * 1e6))),
  payout: () =>
    payoutTick({ db, chain, chainId: 4663, dailyLimitMicro: 10n ** 12n, staleSeconds: 0, retrySeconds: 0 }),
  async machines() {
    await refreshOffers(machines);
    await tickCompute(machines);
    await tickDisks(machines);
  },
  gpu: async ({ use }) => {
    for (const m of machines.provider.machines.values()) m.gpuUse = use;
  },
  meta: async ({ address, meta }) => void registry.set(address.toLowerCase(), meta),
  account: async ({ address }) => ensureAccount(db, getAddress(address)),
  sql: ({ text, params }) => db.query(text, params),
};
createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    try {
      const out = await controls[req.url!.slice(1)]!(body ? JSON.parse(body) : {});
      res.end(JSON.stringify(out ?? null, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });
}).listen(8811, "127.0.0.1");
serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 8810 }, () => console.log("dev api ready"));
