import { erc20Abi, numberToHex, parseAbi, parseAbiItem, type Hex, type PublicClient } from "viem";
import { isRangeRefused, type Pacer } from "@noderune/privacy";
import type { SimStep, TokenReads } from "./token-check.js";

/** Uniswap v4 on this chain (developers.uniswap.org). */
const POOL_MANAGER = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const POSITION_MANAGER = "0x58daec3116aae6D93017bAAea7749052E8a04fA7";
const poolKeysAbi = parseAbi([
  "function poolKeys(bytes25 id) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)",
]);
const initialized = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
);
/** The widest look back the RPC allows for one contract. */
const LOOK_BACK = 9_900_000n;
/** A wide read that would have to wait longer than this is left out, and the answer says so. */
const PATIENCE_MS = 9_000;

interface RawBlock {
  calls?: { status?: string; returnData?: Hex }[];
}

/**
 * `first` talks to the main RPC only: a backup that refuses past blocks would hide that the main one
 * just wanted a shorter range. `pacer` is the one all wide log reads share, so that payments keep their room.
 */
export function tokenReads(client: PublicClient, first: PublicClient, pacer: Pacer): TokenReads {
  return {
    call: async (to, data) => (await client.call({ to, data })).data ?? "0x",
    getCode: (address) => client.getCode({ address }),
    getSlot: (address, slot) => client.getStorageAt({ address, slot }),
    blockTime: async (block) => Number((await client.getBlock({ blockNumber: block })).timestamp),
    head: () => first.getBlockNumber(),
    async simulate(now, later) {
      const { timestamp, baseFeePerGas } = await client.getBlock();
      const fee = baseFeePerGas ?? 0n;
      // Priced and paid for like a real transaction: a free one would give the test away to the token.
      const calls = (steps: SimStep[]) =>
        steps.map((s) => ({
          from: s.from,
          to: s.to,
          input: s.data,
          gas: numberToHex(3_000_000n),
          maxFeePerGas: numberToHex(fee * 2n),
          maxPriorityFeePerGas: "0x0",
        }));
      const money = Object.fromEntries(
        [...now, ...later].map((s) => [s.from, { balance: numberToHex(10n ** 18n) }]),
      );
      const baseFee = { baseFeePerGas: numberToHex(fee) };
      const blocks = (await client.request({
        method: "eth_simulateV1",
        params: [
          {
            validation: false,
            blockStateCalls: [
              { blockOverrides: baseFee, stateOverrides: money, calls: calls(now) },
              {
                blockOverrides: { ...baseFee, time: numberToHex(timestamp + 3_600n) },
                calls: calls(later),
              },
            ],
          },
          "latest",
        ],
      } as never)) as unknown as RawBlock[];
      const read = (i: number, steps: SimStep[]) => {
        const got = blocks?.[i]?.calls;
        if (got?.length !== steps.length) throw new Error("eth_simulateV1 returned no usable answer");
        return got.map((r) => ({ ok: r.status === "0x1", data: r.returnData ?? ("0x" as Hex) }));
      };
      return [read(0, now), read(1, later)];
    },
    async transfers(token, fromBlock, toBlock) {
      await pacer.take(Date.now() + PATIENCE_MS);
      try {
        const logs = await first.getContractEvents({
          address: token,
          abi: erc20Abi,
          eventName: "Transfer",
          fromBlock,
          toBlock,
          strict: true,
        });
        return logs.map((l) => ({
          from: l.args.from,
          to: l.args.to,
          tx: l.transactionHash,
          block: l.blockNumber,
        }));
      } catch (err) {
        if (isRangeRefused(err)) return null;
        throw err;
      }
    },
    receiptLogs: async (tx) =>
      (await client.getTransactionReceipt({ hash: tx })).logs.map((l) => ({
        address: l.address,
        topics: l.topics,
        data: l.data,
      })),
    async poolOf(id) {
      const [currency0, currency1, , tickSpacing, hooks] = await client.readContract({
        address: POSITION_MANAGER,
        abi: poolKeysAbi,
        functionName: "poolKeys",
        args: [id.slice(0, 52) as Hex],
      });
      if (tickSpacing !== 0) return { currency0, currency1, hooks };
      // Made without Uniswap's position manager: only the market's first event names its coins.
      const head = await first.getBlockNumber();
      await pacer.take(Date.now() + PATIENCE_MS);
      const [made] = await first.getLogs({
        address: POOL_MANAGER,
        event: initialized,
        args: { id },
        fromBlock: head > LOOK_BACK ? head - LOOK_BACK : 0n,
        toBlock: head,
        strict: true,
      });
      return made
        ? { currency0: made.args.currency0, currency1: made.args.currency1, hooks: made.args.hooks }
        : null;
    },
  };
}
