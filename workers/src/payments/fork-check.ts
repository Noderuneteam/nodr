/**
 * Manual check of the payout worker against the real USDG contract on a local fork:
 *   anvil --fork-url <rpc> --port 8599   then   tsx workers/src/payments/fork-check.ts <address holding USDG>
 * Sends nothing to the live chain.
 */
import {
  createPublicClient,
  encodeFunctionData,
  http,
  parseAbi,
  parseEther,
  parseGwei,
  toEventSelector,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { chainFor, MAINNET } from "@noderune/chain";
import { credit, ensureAccount, getWithdrawal, requestWithdrawal } from "@noderune/db";
import { createTestDb } from "@noderune/db/testing";
import { createPayoutChain } from "./payout-chain.js";
import { payoutTick, withdrawalNonce } from "./payout.js";

const url = "http://127.0.0.1:8599";
const chain = chainFor("mainnet");
const client = createPublicClient({ chain, transport: http(url) });
const rpc = (method: string, params: unknown[]): Promise<Hex> => client.request({ method, params } as never);
const usdg = MAINNET.usdg;
const erc20 = parseAbi([
  "function transfer(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const balanceOf = (a: Address) =>
  client.readContract({ address: usdg, abi: erc20, functionName: "balanceOf", args: [a] });
const check = (name: string, ok: boolean, info: unknown = "") => {
  console.log(ok ? "ok  " : "FAIL", name, String(info));
  if (!ok) process.exitCode = 1;
};

if (!(await client.request({ method: "web3_clientVersion" } as never).then(String)).startsWith("anvil"))
  throw new Error("Not a local fork");
const holder = process.argv[2] as Address;
const account = privateKeyToAccount(generatePrivateKey());
const user = privateKeyToAccount(generatePrivateKey()).address;
await rpc("anvil_setBalance", [account.address, toHex(parseEther("1"))]);
await rpc("anvil_setBalance", [holder, toHex(parseEther("1"))]);
await rpc("anvil_impersonateAccount", [holder]);
const fund: Hex = await rpc("eth_sendTransaction", [
  {
    from: holder,
    to: usdg,
    data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [account.address, 20_000_000n] }),
  },
]);
await client.waitForTransactionReceipt({ hash: fund });
check("payout wallet holds 20 USDG", (await balanceOf(account.address)) === 20_000_000n);

const db = await createTestDb();
const accountId = await ensureAccount(db, user);
await credit(db, { accountId, kind: "deposit", amount: 12_345_678n, key: "d" });
const w = await requestWithdrawal(
  db,
  { accountId, chainId: chain.id, amountMicro: "all" },
  { minMicro: 1n, autoMicro: 10n ** 12n, maxPerDay: 5 },
);
const adapter = createPayoutChain({
  client,
  chain,
  writeUrl: url,
  account,
  usdg,
  finality: "latest",
  maxGasPrice: parseGwei("100"),
});
const run = () =>
  payoutTick({
    db,
    chain: adapter,
    chainId: chain.id,
    dailyLimitMicro: 10n ** 12n,
    staleSeconds: 0,
    retrySeconds: 0,
    log: (e, d) => console.log("    ", e, JSON.stringify(d ?? {})),
  });

check("sent", (await run()).sent === 1);
const row = (await getWithdrawal(db, w.id))!;
const receipt = await client.waitForTransactionReceipt({ hash: row.txHash as Hex });
check("real USDG accepted the transfer", receipt.status === "success", `gas ${receipt.gasUsed}`);
check("marked paid", (await run()).paid === 1 && (await getWithdrawal(db, w.id))!.status === "paid");
check("the user's wallet got it", (await balanceOf(user)) === 12_345_678n);

// USDG does not revert on a used nonce. It succeeds, moves nothing and emits another event. Both
// money paths rely on that: no second payout, and no Transfer log for the deposit watcher to credit.
const again = await adapter.sign({
  from: account.address,
  to: user,
  value: 1_000_000n,
  validAfter: 0n,
  validBefore: (await adapter.now()) + 600n,
  nonce: withdrawalNonce(chain.id, w.id),
});
const tx = await adapter.prepare(again);
await adapter.broadcast(tx.raw);
const second = await client.waitForTransactionReceipt({ hash: tx.hash });
check(
  "a second transfer for the same withdrawal moves nothing",
  (await balanceOf(user)) === 12_345_678n && (await balanceOf(account.address)) === 7_654_322n,
);
check(
  "and leaves no Transfer log",
  second.logs.every((l) => l.topics[0] !== toEventSelector("Transfer(address,address,uint256)")),
);
await db.close();
