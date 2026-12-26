import { erc20Abi, numberToHex, type Hex, type PublicClient } from "viem";
import { isRangeRefused } from "@noderune/privacy";
import type { SimStep, TokenReads } from "./token-check.js";

interface RawBlock {
  calls?: { status?: string; returnData?: Hex }[];
}

/**
 * `first` talks to the main RPC only: a backup that refuses past blocks would hide that the main one
 * just wanted a shorter range.
 */
export function tokenReads(client: PublicClient, first: PublicClient): TokenReads {
  return {
    call: async (to, data) => (await client.call({ to, data })).data ?? "0x",
    getCode: (address) => client.getCode({ address }),
    getSlot: (address, slot) => client.getStorageAt({ address, slot }),
    blockTime: async (block) => Number((await client.getBlock({ blockNumber: block })).timestamp),
    head: () => first.getBlockNumber(),
    async simulate(now, later) {
      const { timestamp } = await client.getBlock();
      const calls = (steps: SimStep[]) => steps.map((s) => ({ from: s.from, to: s.to, input: s.data }));
      const blocks = (await client.request({
        method: "eth_simulateV1",
        params: [
          {
            validation: false,
            blockStateCalls: [
              { calls: calls(now) },
              { blockOverrides: { time: numberToHex(timestamp + 3_600n) }, calls: calls(later) },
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
        topic: l.topics[0],
      })),
  };
}
