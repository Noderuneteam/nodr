/**
 * The agent wallet from end to end on a chain of its own: real contracts, the real guard route with the
 * real rules, and the tool exactly as machines download it. Needs Foundry (anvil) and `forge build`.
 *   npx tsx scripts/agent-wallet-local.ts
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import {
  createTestClient,
  createWalletClient,
  http,
  parseAbi,
  parseEther,
  publicActions,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentWalletAbi, agentWalletFactoryAbi, chainFor } from "@noderune/chain";
import { RECEIVER } from "../packages/agent-wallet/src/wallet.js";
import { createViemPaymentSource } from "../workers/src/payments/viem-source.js";
import { processLogs } from "../workers/src/payments/watcher.js";
import {
  addThreat,
  listedAddresses,
  listedDomain,
  ensureAccount,
  getBalance,
  insertPriceSample,
} from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { simulateWithRpc } from "@noderune/security";
import { createApp } from "../apps/api/src/app.js";
import { loadApiConfig } from "../apps/api/src/config.js";
import { loadGuard } from "../apps/api/src/guard.js";

const RPC = "http://127.0.0.1:8745";
const API_PORT = 8746;
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const TOOL = "web/public/machine/wallet-2.mjs";
const home = mkdtempSync(join(tmpdir(), "agent-wallet-"));
const env = {
  ...process.env,
  NODERUNE_HOME: home,
  NODERUNE_RPC: RPC,
  NODERUNE_API: `http://127.0.0.1:${API_PORT}`,
};

let failed = 0;
const check = (what: string, ok: boolean, got?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `\n     got: ${JSON.stringify(got)}`}`);
};
const run = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(process.execPath, [TOOL, ...args], { env }, (err, out, errOut) =>
      done({ code: err ? 1 : 0, out: `${out}${errOut}`.trim() }),
    ),
  );
const code = (file: string, name: string, field: "bytecode" | "deployedBytecode") =>
  (
    JSON.parse(readFileSync(`contracts/out/${file}/${name}.json`, "utf8")) as Record<
      string,
      { object: `0x${string}` }
    >
  )[field]!.object;

const anvil = spawn("anvil", ["--port", "8745", "--chain-id", "4663", "--silent"], { stdio: "inherit" });
let mcp: ChildProcess | undefined;
let server: ReturnType<typeof serve> | undefined;
const db = await createTestDb();
try {
  const chain = { ...chainFor("mainnet"), rpcUrls: { default: { http: [RPC] } } };
  const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) }).extend(publicActions);
  for (let i = 0; ; i++) {
    if (
      await test.getChainId().then(
        () => true,
        () => false,
      )
    )
      break;
    if (i > 100) throw new Error("anvil did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  // Anvil's first public test account.
  const owner = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
  const signer = createWalletClient({ account: owner, chain, transport: http(RPC) });
  const mined = async (hash: `0x${string}`) => {
    const r = await test.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`failed: ${hash}`);
    return r;
  };
  const guardKey = generatePrivateKey();
  const deployed = await mined(
    await signer.deployContract({
      abi: parseAbi(["constructor(address guard)"]),
      bytecode: code("AgentWallet.sol", "AgentWalletFactory", "bytecode"),
      args: [privateKeyToAccount(guardKey).address],
    }),
  );
  const factory = deployed.contractAddress!;
  Object.assign(env, { NODERUNE_FACTORY: factory });
  await test.setCode({
    address: RECEIVER,
    bytecode: code("PaymentReceiver.sol", "PaymentReceiver", "deployedBytecode"),
  });
  await mined(
    await signer.writeContract({ address: factory, abi: agentWalletFactoryAbi, functionName: "create" }),
  );
  const wallet = await test.readContract({
    address: factory,
    abi: agentWalletFactoryAbi,
    functionName: "walletOf",
    args: [owner.address],
  });
  await test.setCode({ address: USDG, bytecode: code("AgentWallet.t.sol", "Token", "deployedBytecode") });
  const tokenAbi = parseAbi([
    "function mint(address to, uint256 amount)",
    "function balanceOf(address) view returns (uint256)",
  ]);
  await mined(
    await signer.writeContract({
      address: USDG,
      abi: tokenAbi,
      functionName: "mint",
      args: [wallet, 100_000_000n],
    }),
  );
  const usdgOf = (a: `0x${string}`) =>
    test.readContract({ address: USDG, abi: tokenAbi, functionName: "balanceOf", args: [a] });

  const app = createApp({
    db,
    config: loadApiConfig({
      NODERUNE_NETWORK: "mainnet",
      DATABASE_URL: "postgres://unused",
      PAYMENT_RECEIVER_ADDRESS: USDG,
      APP_ORIGIN: "https://noderune.com",
    }),
    chainId: 4663,
    verifySiwe: async () => false,
    simulateAuthorization: async () => null,
    guard: loadGuard(test as never, { AGENT_WALLET_FACTORY: factory, GUARD_PRIVATE_KEY: guardKey })!,
    security: {
      chain: {
        chainId: 4663,
        getCode: (address) => test.getCode({ address }),
        simulate: (call) => simulateWithRpc(test as never, call),
      },
      threats: { listedAddresses: (a) => listedAddresses(db, a) },
      listedDomain: (d) => listedDomain(db, d),
      delegateAllowlist: [],
    },
  });
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: API_PORT });

  const agent = (await run("address")).out as `0x${string}`;
  check(
    "makes an address once and keeps it",
    /^0x\w{40}$/.test(agent) && (await run("address")).out === agent,
    agent,
  );
  if (process.platform !== "win32")
    check("only the user can read the key", (statSync(join(home, "agent.key")).mode & 0o777) === 0o600);
  check(
    "does not pay without a wallet",
    (await run("pay", "1", "USDG", owner.address)).out.startsWith("No wallet yet"),
  );
  const early = await run("use", wallet);
  check(
    "does not use a wallet it is not the agent of",
    early.code === 1 && early.out.includes("another agent"),
    early,
  );

  const until = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
  await mined(
    await signer.writeContract({
      address: wallet,
      abi: agentWalletAbi,
      functionName: "setUp",
      args: [
        agent,
        until,
        parseEther("0.001"),
        [zeroAddress, USDG],
        [
          { perPayment: parseEther("0.01"), perDay: parseEther("0.02") },
          { perPayment: 5_000_000n, perDay: 8_000_000n },
        ],
      ],
      value: parseEther("0.101"),
    }),
  );
  const used = await run("use", wallet);
  check("uses it after the owner set it up", used.code === 0 && used.out.includes('"mayPay": true'), used);

  const shop = privateKeyToAccount(generatePrivateKey()).address;
  const paid = await run("pay", "2.5", "USDG", shop);
  check("pays USDG", paid.code === 0 && (await usdgOf(shop)) === 2_500_000n, paid);
  const eth = await run("pay", "0.004", "ETH", shop, "--site", "https://shop.example");
  check(
    "pays ETH",
    eth.code === 0 && (await test.getBalance({ address: shop })) === parseEther("0.004"),
    eth,
  );

  const refused = async (what: string, says: string, ...args: string[]) => {
    const before = [await usdgOf(wallet), await test.getBalance({ address: wallet })].join();
    const r = await run("pay", ...args);
    const after = [await usdgOf(wallet), await test.getBalance({ address: wallet })].join();
    check(what, r.code === 1 && r.out.includes(says) && before === after, r);
  };
  await refused("stops at the limit per payment", "at most 5 USDG", "5.01", "USDG", shop);
  await refused("stops a payment it cannot cover", "Refused by the check", "500", "USDG", shop);
  await run("pay", "5", "USDG", shop);
  await refused("stops at the daily limit", "0.5 USDG left today", "0.51", "USDG", shop);
  const thief = privateKeyToAccount(generatePrivateKey()).address;
  await addThreat(db, { kind: "address", value: thief, reason: "drainer", source: "manual" });
  await addThreat(db, { kind: "domain", value: "bad.example", reason: "phishing", source: "manual" });
  await refused("refuses a listed address", "Refused by the check", "0.1", "USDG", thief);
  await refused(
    "refuses a listed website",
    "bad.example",
    "0.1",
    "USDG",
    shop,
    "--site",
    "https://bad.example/pay",
  );
  const twin = `${shop.slice(0, 8)}${"0".repeat(28)}${shop.slice(-6)}`.toLowerCase();
  await refused("refuses a look-alike of an address it paid", "Refused by the check", "0.1", "USDG", twin);
  await refused("refuses a mistyped address", "not an address", "0.1", "USDG", `${shop.slice(0, -1)}z`);
  await refused("refuses too many decimals", "at most 6 decimals", "0.0000001", "USDG", shop);

  // An answer that got lost: the tool wrote the payment down, but never heard how it ended.
  const lost = (hash: string, deadline: number) => {
    const file = join(home, "wallet.json");
    const s = JSON.parse(readFileSync(file, "utf8")) as object;
    writeFileSync(file, JSON.stringify({ ...s, sent: { hash, what: "0.001 ETH", to: shop, deadline } }));
  };
  const now = Number((await test.getBlock()).timestamp);
  const earlier = (JSON.parse(eth.out) as { transaction: string }).transaction;
  const nowhere = `0x${"12".repeat(32)}`;
  lost(nowhere, now + 600);
  await refused("waits for a payment on its way", "still on its way", "0.001", "ETH", shop);
  await refused("and keeps waiting", "still on its way", "0.001", "ETH", shop);
  lost(earlier, now + 600);
  await refused("tells that it went through instead of paying twice", "did go through", "0.001", "ETH", shop);
  const second = await run("pay", "0.001", "ETH", shop);
  check("pays again when asked again", second.code === 0, second);
  lost(nowhere, now - 600);
  const late = await run("pay", "0.001", "ETH", shop);
  check("goes on after one that can no longer arrive", late.code === 0, late);
  check("forgets it then", !readFileSync(join(home, "wallet.json"), "utf8").includes('"sent"'));

  // Into the owner's balance, read back by the real watcher.
  const fromBlock = await test.getBlockNumber({ cacheTime: 0 });
  const topUps = [await run("topup", "0.4", "USDG"), await run("topup", "0.002", "eth")];
  check(
    "tops up with both currencies",
    topUps.every((r) => r.code === 0) && topUps[0]!.out.includes(owner.address),
    topUps,
  );
  const small = await run("topup", "0.001", "USDG");
  check("refuses a top-up too small to count", small.code === 1 && small.out.includes("least"), small);
  const other = await run("topup", "1", shop);
  check("tops up with USDG and ETH only", other.code === 1 && other.out.includes("USDG or ETH"), other);
  const source = createViemPaymentSource({
    clients: [test as never],
    receiver: RECEIVER,
    usdg: USDG,
    weth: zeroAddress,
    pool: zeroAddress,
    agentWalletFactory: factory,
    confirmations: 1,
    finality: "latest",
  });
  const toBlock = await test.getBlockNumber({ cacheTime: 0 });
  const logs = await source.getPaymentLogs(fromBlock, toBlock);
  await insertPriceSample(db, 4663, toBlock + 1n, 3_000_000_000n);
  await insertPriceSample(db, 4663, fromBlock, 3_000_000_000n);
  await processLogs(
    { db, source, chainId: 4663, receiver: RECEIVER, usdg: USDG, startBlock: 0n, maxChunk: 100n },
    logs,
    [fromBlock, toBlock],
  );
  const credited = await getBalance(db, await ensureAccount(db, owner.address));
  check("credits the owner, not the wallet", logs.length === 2 && credited === 6_400_000n, {
    credited: String(credited),
    logs: logs.length,
  });

  // The same over the Model Context Protocol, with two payments at the same moment.
  mcp = spawn(process.execPath, [TOOL, "mcp"], { env, stdio: ["pipe", "pipe", "inherit"] });
  const answers = new Map<
    number,
    { result: { isError?: boolean; content: { text: string }[]; tools: object[] } }
  >();
  let rest = "";
  mcp.stdout!.on("data", (d: Buffer) => {
    const lines = (rest + d.toString()).split("\n");
    rest = lines.pop()!;
    for (const l of lines) {
      const m = JSON.parse(l) as { id: number } & never;
      answers.set((m as { id: number }).id, m);
    }
  });
  const send = (m: object) => mcp!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  const payment = (id: number, amount: string) =>
    send({
      id,
      method: "tools/call",
      params: { name: "wallet_pay", arguments: { amount, currency: "ETH", to: shop } },
    });
  payment(3, "0.001");
  payment(4, "0.002");
  send({ id: 5, method: "tools/call", params: { name: "wallet_pay", arguments: { amount: 1 } } });
  mcp.stdin!.end(); // it still finishes what is under way
  await new Promise((r) => mcp!.on("close", r));
  check("lists its three tools", answers.get(2)?.result.tools.length === 3, answers.get(2));
  const both = [3, 4].every((i) => answers.get(i) && !answers.get(i)!.result.isError);
  check(
    "pays twice in a row over MCP",
    both && (await test.getBalance({ address: shop })) === parseEther("0.009"),
    [answers.get(3), answers.get(4)],
  );
  check("says what is missing over MCP", answers.get(5)?.result.isError === true, answers.get(5));

  await mined(
    await signer.writeContract({
      address: wallet,
      abi: agentWalletAbi,
      functionName: "setAgent",
      args: [zeroAddress, 0n],
    }),
  );
  await refused("stops at once when the owner stops it", "agent_stopped", "0.001", "ETH", shop);
  const left = await test.getBalance({ address: wallet });
  await mined(
    await signer.writeContract({
      address: wallet,
      abi: agentWalletAbi,
      functionName: "withdraw",
      args: [zeroAddress, owner.address, left],
    }),
  );
  check("the owner takes the rest out alone", (await test.getBalance({ address: wallet })) === 0n);
} finally {
  mcp?.kill();
  server?.close();
  await db.close();
  anvil.kill();
  rmSync(home, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
