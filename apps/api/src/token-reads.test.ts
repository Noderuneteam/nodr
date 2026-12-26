import { createPublicClient, custom, encodeAbiParameters, zeroAddress, type Hex } from "viem";
import { expect, it } from "vitest";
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

it("asks Uniswap which coins a market has", async () => {
  const { reads } = open(() => poolKey(60));
  expect(await reads.poolOf(ID)).toEqual({ currency0: zeroAddress, currency1: COIN, hooks: HOOKS });
});

it("falls back to the market's first event", async () => {
  const { reads, asked } = open((method) =>
    method === "eth_call" ? poolKey(0) : method === "eth_blockNumber" ? "0x64" : [],
  );
  expect(await reads.poolOf(ID)).toBeNull();
  expect(asked.at(-1)).toMatchObject({
    method: "eth_getLogs",
    params: [{ fromBlock: "0x0", toBlock: "0x64" }],
  });
});

it("pays for the test like a real transaction, an hour apart", async () => {
  const { reads, asked } = open((method) =>
    method === "eth_getBlockByNumber"
      ? { number: "0x1", timestamp: "0x64", baseFeePerGas: "0x7", transactions: [] }
      : [{ calls: [{ status: "0x1", returnData: word(5n) }] }, { calls: [{ status: "0x0" }] }],
  );
  const step = { from: HOOKS, to: COIN, data: "0x" } as const;
  expect(await reads.simulate([step], [step])).toEqual([
    [{ ok: true, data: word(5n) }],
    [{ ok: false, data: "0x" }],
  ]);
  const [now, later] = (asked.at(-1)!.params[0] as unknown as { blockStateCalls: Record<string, never>[] })
    .blockStateCalls;
  expect(now).toMatchObject({
    blockOverrides: { baseFeePerGas: "0x7" },
    stateOverrides: { [HOOKS]: { balance: "0xde0b6b3a7640000" } },
    calls: [{ maxFeePerGas: "0xe" }],
  });
  expect(later).toMatchObject({ blockOverrides: { time: "0xe74" } });
});
