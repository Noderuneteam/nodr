import {
  createWalletClient,
  getAddress,
  http,
  isAddress,
  parseAbi,
  parseGwei,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { chainFor, createChainClient, MAINNET, parseRpcUrls } from "@noderune/chain";
import { loadBaseConfig } from "@noderune/core";
import { createPgDb } from "@noderune/db";
import { judgeReport, loadAiProvider } from "@noderune/ai";
import type { VerifierChain } from "@noderune/immunity";
import { createLogger, safeErrorText, sleep } from "../runtime.js";
import { buildRoot, processReports, publishRoots, type RegistryPublisher } from "./worker.js";

const POLL_MS = 30_000;

const registryAbi = parseAbi([
  "function version() view returns (uint64)",
  "function root() view returns (bytes32)",
  "function publish(bytes32 newRoot, uint64 newVersion, uint32 count, bytes32 newDatasetHash)",
]);

const addressList = z
  .string()
  .default("")
  .transform((v, ctx): Address[] => {
    const items = v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of items)
      if (!isAddress(s, { strict: false })) ctx.addIssue({ code: "custom", message: "not an address" });
    return items.filter((s) => isAddress(s, { strict: false })).map((s) => getAddress(s));
  });

async function main(): Promise<void> {
  const config = loadBaseConfig();
  const extra = z
    .object({
      /** Extra addresses that reports can never get listed (comma-separated). */
      IMMUNITY_PROTECTED_ADDRESSES: addressList,
      /** ThreatRegistry contract. Without it (and the key) roots are built but not published. */
      THREAT_REGISTRY_ADDRESS: z.string().optional(),
      IMMUNITY_PUBLISHER_KEY: z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/)
        .optional(),
      IMMUNITY_MAX_GAS_GWEI: z
        .string()
        .regex(/^\d+(\.\d{1,9})?$/)
        .default("1"),
      /** Let the judge list "strong" reports without review. Keep false until reports carry a bond. */
      IMMUNITY_AUTO_LIST: z.enum(["true", "false"]).default("false"),
    })
    .safeParse(process.env);
  // Never echo values: issues only name the field.
  if (!extra.success)
    throw new Error(`Invalid configuration: ${extra.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  const { IMMUNITY_PUBLISHER_KEY: key, THREAT_REGISTRY_ADDRESS: registryRaw } = extra.data;
  if (Boolean(key) !== Boolean(registryRaw))
    throw new Error("Set both THREAT_REGISTRY_ADDRESS and IMMUNITY_PUBLISHER_KEY, or neither");
  if (registryRaw && !isAddress(registryRaw, { strict: false }))
    throw new Error("THREAT_REGISTRY_ADDRESS is not an address");

  const log = createLogger("immunity");
  const network = config.NODERUNE_NETWORK;
  const chain = chainFor(network);
  const rpcUrls = parseRpcUrls(config.RPC_URLS);
  const client = createChainClient(network, rpcUrls);
  const reported = await client.getChainId();
  if (reported !== chain.id) throw new Error(`RPC reports chain ${reported}, expected ${chain.id}`);

  const verifier: VerifierChain = {
    async getTx(hash) {
      let tx;
      try {
        tx = await client.getTransaction({ hash });
      } catch (err) {
        if (err instanceof TransactionNotFoundError) return null;
        throw err;
      }
      let receipt;
      try {
        receipt = await client.getTransactionReceipt({ hash });
      } catch (err) {
        if (err instanceof TransactionReceiptNotFoundError) return null; // still pending
        throw err;
      }
      return {
        hash,
        from: tx.from,
        to: tx.to ?? null,
        value: tx.value,
        status: receipt.status,
        logs: receipt.logs.map((l) => ({ address: l.address, topics: l.topics as Hex[], data: l.data })),
      };
    },
  };

  let publisher: RegistryPublisher | undefined;
  if (key && registryRaw) {
    const registry = getAddress(registryRaw);
    const account = privateKeyToAccount(key as Hex);
    const urls = rpcUrls.length > 0 ? rpcUrls : [...chain.rpcUrls.default.http];
    // No retries on the write path: a send is never silently repeated.
    const wallet = createWalletClient({
      account,
      chain,
      transport: http(urls[0]!, { retryCount: 0, timeout: 15_000 }),
    });
    const maxGasPrice = parseGwei(extra.data.IMMUNITY_MAX_GAS_GWEI);
    publisher = {
      chainId: chain.id,
      async state() {
        const at = { address: registry, abi: registryAbi, blockNumber: await client.getBlockNumber() };
        const [version, root] = await Promise.all([
          client.readContract({ ...at, functionName: "version" }),
          client.readContract({ ...at, functionName: "root" }),
        ]);
        return { version: BigInt(version), root };
      },
      async publish(root, version, leafCount, datasetHash) {
        const gasPrice = await client.getGasPrice();
        if (gasPrice > maxGasPrice) throw new Error("gas price above IMMUNITY_MAX_GAS_GWEI");
        return wallet.writeContract({
          address: registry,
          abi: registryAbi,
          functionName: "publish",
          args: [root, version, leafCount, datasetHash],
        });
      },
      async receipt(hash) {
        try {
          return (await client.getTransactionReceipt({ hash })).status;
        } catch (err) {
          if (err instanceof TransactionReceiptNotFoundError) return null;
          throw err;
        }
      },
    };
    log("publisher.ready", { registry, publisher: account.address });
  } else {
    log("publisher.disabled", { message: "roots are built but not published on-chain" });
  }

  const protectedAddresses = [
    ...Object.values(MAINNET).map((a) => getAddress(a)),
    config.PAYMENT_RECEIVER_ADDRESS,
    config.USDG_ADDRESS,
    config.WETH_ADDRESS,
    ...(registryRaw ? [getAddress(registryRaw)] : []),
    ...extra.data.IMMUNITY_PROTECTED_ADDRESSES,
  ];
  const db = createPgDb(config.DATABASE_URL);
  const ai = loadAiProvider(process.env, log);
  log(ai ? "judge.ready" : "judge.disabled", ai ? { provider: ai.label } : {});
  const judge = ai
    ? (input: { report: { note: string | null; kind: string; target: string }; verdict: unknown }) =>
        judgeReport(
          ai,
          { kind: input.report.kind, target: input.report.target, verdict: input.verdict },
          input.report.note,
        )
    : undefined;
  const deps = {
    db,
    chain: verifier,
    protectedAddresses,
    ...(judge ? { judge } : {}),
    autoList: extra.data.IMMUNITY_AUTO_LIST === "true",
    ...(publisher ? { publisher } : {}),
    log,
  };

  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));
  log("start", { chainId: chain.id, protected: protectedAddresses.length });

  while (!stopping) {
    try {
      const counts = await processReports(deps);
      if (Object.keys(counts).length) log("reports", counts);
      await buildRoot(deps);
      await publishRoots(deps);
    } catch (err) {
      log("tick.error", { error: safeErrorText(err) });
    }
    await sleep(POLL_MS, () => stopping);
  }
  await db.close();
  log("stop");
}

main().catch((err) => {
  console.error(safeErrorText(err));
  process.exit(1);
});
