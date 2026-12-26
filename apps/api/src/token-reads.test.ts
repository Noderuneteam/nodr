import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  multicall3Abi,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { describe, expect, it } from "vitest";
import { tokenReads } from "./token-reads.js";

const COIN = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const HOOKS = "0x1111111111111111111111111111111111111111";
const ID: Hex = `0x${"ab".repeat(32)}`;
const word = (n: bigint) => encodeAbiParameters([{ type: "uint256" }], [n]);

/** The real client in front of a made-up node, so that addresses and encodings are checked too. */
function open(node: (method: string, params: never[]) => unknown) {
  const asked: { method: string; params: never[] }[] = [];
  const client = createPublicClient({
    transport: custom(
      {
        request: async ({ method, params }: { method: string; params: never[] }) => {
          asked.push({ method, params });
          return node(method, params);
        },
      },
      { retryCount: 0 },
    ),
  });
  const pacer = { take: async () => {} } as never;
  return { reads: tokenReads(client, client, pacer), asked };
}

const poolKey = (tickSpacing: number) =>
  encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [zeroAddress, COIN, 0, tickSpacing, HOOKS],
  );

const POOL = { currency0: zeroAddress, currency1: COIN, fee: 0, tickSpacing: 60, hooks: HOOKS } as const;

it("asks Uniswap what a market is made of", async () => {
  const { reads } = open(() => poolKey(60));
  expect(await reads.poolOf(ID, false)).toEqual(POOL);
});

it("falls back to the market's first event, but only when told to", async () => {
  const { reads, asked } = open((method) =>
    method === "eth_call" ? poolKey(0) : method === "eth_blockNumber" ? "0x64" : [],
  );
  expect(await reads.poolOf(ID, false)).toBeNull();
  expect(asked.map((a) => a.method)).not.toContain("eth_getLogs");
  expect(await reads.poolOf(ID, true)).toBeNull();
  expect(asked.at(-1)).toMatchObject({
    method: "eth_getLogs",
    params: [{ fromBlock: "0x0", toBlock: "0x64" }],
  });
});

type Call = { from: Address; to: Address; value: Hex; maxFeePerGas: Hex };
type Block = { blockOverrides: object; stateOverrides?: Record<string, { balance: Hex }>; calls: Call[] };
/** A node where everybody has `balance` and each simulated call answers with `say`. */
const simulating = (balance: bigint, say: (block: number, call: number, of: number) => bigint | null) =>
  open((method, params) => {
    if (method === "eth_getBlockByNumber")
      return { number: "0x1", timestamp: "0x64", baseFeePerGas: "0x7", miner: HOOKS, transactions: [] };
    if (method === "eth_call") {
      const { args } = decodeFunctionData({
        abi: multicall3Abi,
        data: (params[0] as unknown as { data: Hex }).data,
      });
      return encodeFunctionResult({
        abi: multicall3Abi,
        functionName: "aggregate3",
        result: (args![0] as unknown[]).map(() => ({ success: true, returnData: word(balance) })),
      });
    }
    return (params[0] as unknown as { blockStateCalls: Block[] }).blockStateCalls.map((b, i) => ({
      calls: b.calls.map((_, j) => {
        const r = say(i, j, b.calls.length);
        return r === null ? { status: "0x0" } : { status: "0x1", returnData: word(r) };
      }),
    }));
  });
const blocksOf = (asked: { method: string; params: never[] }[]) =>
  asked
    .filter((a) => a.method === "eth_simulateV1")
    .map((a) => (a.params[0] as unknown as { blockStateCalls: Block[] }).blockStateCalls);

it("pays for the test like a real transaction, an hour apart", async () => {
  const step = { from: HOOKS, to: COIN, data: "0x" } as const;
  const poor = simulating(0n, (block) => (block ? null : 5n));
  expect(await poor.reads.simulate([step], [step])).toEqual([
    [{ ok: true, data: word(5n) }],
    [{ ok: false, data: "0x" }],
  ]);
  const [[now, later]] = blocksOf(poor.asked) as [[Block, Block]];
  expect(now).toMatchObject({
    blockOverrides: { baseFeePerGas: "0x7", feeRecipient: HOOKS },
    calls: [{ maxFeePerGas: "0xe" }],
  });
  expect(BigInt(now.stateOverrides![HOOKS]!.balance)).toBeGreaterThan(10n ** 16n);
  expect(later).toMatchObject({ blockOverrides: { time: "0xe74" } });
  // Who can pay is left alone.
  const rich = simulating(10n ** 18n, () => 5n);
  await rich.reads.simulate([step], [step]);
  expect(blocksOf(rich.asked)[0]![0]!.stateOverrides).toEqual({});
});

describe("a trade in a market", () => {
  const spend = 10n ** 15n;

  it("counts what comes back from what was spent", async () => {
    // 1,000 tokens arrive, 980 are sold, and half of their price comes back.
    let paid = 0n;
    const node = simulating(0n, (block, call, of) =>
      call < of - 1 ? 1n : block === 0 ? 1_000n : (paid * 98n) / 200n,
    );
    paid = spend;
    const r = await node.reads.trade(POOL, COIN, spend);
    expect(r.bought).toBe(true);
    // The amount differs a little each time.
    expect(r.lost).toBeGreaterThanOrEqual(5_000);
    expect(r.lost).toBeLessThan(5_500);
    const [first, second] = blocksOf(node.asked);
    expect([first!.length, second!.length]).toEqual([1, 2]);
    expect(BigInt(first![0]!.calls[0]!.value)).toBeGreaterThanOrEqual(spend);
  });

  it("tells a sale that fails from a buy that fails", async () => {
    const noSale = simulating(0n, (block, call) => (block === 1 && call === 2 ? null : 1_000n));
    expect(await noSale.reads.trade(POOL, COIN, spend)).toEqual({ bought: true, lost: null });
    const nothingBack = simulating(0n, (block, call) => (block === 1 && call === 3 ? 0n : 1_000n));
    expect(await nothingBack.reads.trade(POOL, COIN, spend)).toEqual({ bought: true, lost: null });
    const noBuy = simulating(0n, (_, call) => (call === 0 ? null : 1_000n));
    expect(await noBuy.reads.trade(POOL, COIN, spend)).toEqual({ bought: false, lost: null });
  });

  it("gets the other coin from the market when that is not ETH", async () => {
    const node = simulating(0n, () => 1_000n);
    await node.reads.trade({ ...POOL, currency0: HOOKS }, COIN, 2_000_000n);
    const [first] = blocksOf(node.asked)[0]!;
    expect(first!.calls.map((c) => c.to)).toHaveLength(5);
    expect(first!.calls.every((c) => BigInt(c.value) === 0n)).toBe(true);
  });
});
