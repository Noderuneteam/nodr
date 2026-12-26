import { randomBytes, randomInt } from "node:crypto";
import {
  bytesToHex,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  maxUint256,
  multicall3Abi,
  numberToHex,
  parseAbi,
  parseAbiItem,
  parseAbiParameters,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { MAINNET } from "@noderune/chain";
import { isRangeRefused, type Pacer } from "@noderune/privacy";
import { PERMIT2 } from "@noderune/security";
import { brokeIt } from "./permissions.js";
import {
  allowOnPermit2,
  lost,
  type PoolKey,
  type SimAnswer,
  type SimStep,
  type TokenReads,
} from "./token-check.js";

/** Uniswap v4 on this chain (developers.uniswap.org). */
const POOL_MANAGER = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const POSITION_MANAGER = "0x58daec3116aae6D93017bAAea7749052E8a04fA7";
/** Uniswap's Universal Router: the way its own app trades. */
const ROUTER = "0x8876789976dEcBfCbBbe364623C63652db8C0904";
const GAS = 3_000_000n;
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

const routerAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
/**
 * One Uniswap v4 trade: swap this much, pay for it, send all that comes out to `to`. The router of this chain
 * wants a lowest price before the last field. Without it, markets against ETH work by luck and others fail.
 */
function swap(p: PoolKey, zeroForOne: boolean, amount: bigint, to: Address): Hex {
  const [pays, gets] = zeroForOne ? [p.currency0, p.currency1] : [p.currency1, p.currency0];
  const parts = [
    encodeAbiParameters(
      parseAbiParameters("((address,address,uint24,int24,address),bool,uint128,uint128,uint256,bytes)"),
      [[[p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks], zeroForOne, amount, 1n, 0n, "0x"]],
    ),
    encodeAbiParameters(parseAbiParameters("address, uint256"), [pays, amount]),
    encodeAbiParameters(parseAbiParameters("address, address, uint256"), [gets, to, 0n]),
  ];
  const input = encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), ["0x060c0e", parts]);
  return encodeFunctionData({ abi: routerAbi, functionName: "execute", args: ["0x10", [input], 2n ** 40n] });
}
const randomAddress = () => getAddress(bytesToHex(randomBytes(20)));
const amountIn = (r: SimAnswer | undefined) => (r?.ok && r.data.length === 66 ? BigInt(r.data) : 0n);

interface RawBlock {
  calls?: { status?: string; returnData?: Hex }[];
}

/**
 * `first` talks to the main RPC only: a backup that refuses past blocks would hide that the main one
 * just wanted a shorter range. `pacer` is the one all wide log reads share, so that payments keep their room.
 */
export function tokenReads(client: PublicClient, first: PublicClient, pacer: Pacer): TokenReads {
  /** Each list runs an hour after the one before it, on top of what that one did. */
  async function simulate(lists: SimStep[][]): Promise<SimAnswer[][]> {
    const steps = lists.flat();
    const senders = [...new Set(steps.map((x) => x.from))];
    const [{ timestamp, baseFeePerGas, miner }, balances] = await Promise.all([
      client.getBlock(),
      client.multicall({
        multicallAddress: MAINNET.multicall3,
        allowFailure: false,
        contracts: senders.map(
          (who) =>
            ({
              address: MAINNET.multicall3,
              abi: multicall3Abi,
              functionName: "getEthBalance",
              args: [who],
            }) as const,
        ),
      }),
    ]);
    const fee = baseFeePerGas ?? 0n;
    // Priced and paid for like a real transaction: a free one would give the test away to the token. For the
    // same reason a balance is touched only where it would not pay for the gas.
    const funds: Record<Address, { balance: Hex }> = {};
    senders.forEach((who, i) => {
      const needs = steps
        .filter((x) => x.from === who)
        .reduce((sum, x) => sum + GAS * fee * 2n + (x.value ?? 0n), 0n);
      if (balances[i]! < needs)
        funds[who] = { balance: numberToHex(needs + 10n ** 9n * BigInt(randomInt(10_000_000, 90_000_000))) };
    });
    const blocks = (await client.request({
      method: "eth_simulateV1",
      params: [
        {
          validation: false,
          blockStateCalls: lists.map((list, i) => ({
            blockOverrides: {
              baseFeePerGas: numberToHex(fee),
              // Left out, it would be zero, which no real block has.
              feeRecipient: miner,
              ...(i > 0 ? { time: numberToHex(timestamp + 3_600n * BigInt(i)) } : {}),
            },
            ...(i === 0 ? { stateOverrides: funds } : {}),
            calls: list.map((x) => ({
              from: x.from,
              to: x.to,
              input: x.data,
              value: numberToHex(x.value ?? 0n),
              gas: numberToHex(GAS),
              maxFeePerGas: numberToHex(fee * 2n),
              maxPriorityFeePerGas: "0x0",
            })),
          })),
        },
        "latest",
      ],
    } as never)) as unknown as RawBlock[];
    return lists.map((list, i) => {
      const got = blocks?.[i]?.calls;
      if (got?.length !== list.length) throw new Error("eth_simulateV1 returned no usable answer");
      return got.map((r) => ({ ok: r.status === "0x1", data: r.returnData ?? ("0x" as Hex) }));
    });
  }

  return {
    call: async (to, data) => (await client.call({ to, data })).data ?? "0x",
    getCode: (address) => client.getCode({ address }),
    getSlot: (address, slot) => client.getStorageAt({ address, slot }),
    blockTime: async (block) => Number((await client.getBlock({ blockNumber: block })).timestamp),
    head: () => first.getBlockNumber(),
    simulate: async (now, later) => (await simulate([now, later])) as [SimAnswer[], SimAnswer[]],
    async trade(pool, token, amount) {
      const [me, receiver] = [randomAddress(), randomAddress()];
      const buysFirst = pool.currency0.toLowerCase() !== token.toLowerCase();
      const quote = buysFirst ? pool.currency0 : pool.currency1;
      const native = quote === zeroAddress;
      // Never the same number twice, or a market could know our test by it.
      const spend = amount + (BigInt(randomInt(1_000_000)) % (amount / 10n));
      const approve = (coin: Address): SimStep[] => [
        {
          from: me,
          to: coin,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] }),
        },
        allowOnPermit2(me, coin, ROUTER),
      ];
      const holds = (coin: Address, who: Address): SimStep => ({
        from: me,
        to: coin === zeroAddress ? MAINNET.multicall3 : coin,
        data:
          coin === zeroAddress
            ? encodeFunctionData({ abi: multicall3Abi, functionName: "getEthBalance", args: [who] })
            : encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] }),
      });
      const buy: SimStep[] = [
        ...(native
          ? []
          : [
              {
                from: POOL_MANAGER,
                to: quote,
                data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [me, spend] }),
              } as const,
              ...approve(quote),
            ]),
        { from: me, to: ROUTER, data: swap(pool, buysFirst, spend, me), value: native ? spend : 0n },
        holds(token, me),
      ];
      /** What arrived. Null: one of the steps failed. */
      const boughtIn = (steps: SimAnswer[]) =>
        steps.length === buy.length && steps.every((x) => x.ok) ? amountIn(steps.at(-1)) : 0n;
      try {
        // How much arrives is known only after the first run, and the sale has to name an amount.
        const [first] = await simulate([buy]);
        const part = (boughtIn(first!) * 98n) / 100n;
        if (part === 0n) return { bought: false, lost: null };
        const sell: SimStep[] = [
          ...approve(token),
          { from: me, to: ROUTER, data: swap(pool, !buysFirst, part, receiver) },
          holds(quote, receiver),
        ];
        const [again, sold] = await simulate([buy, sell]);
        const got = boughtIn(again!);
        // The market moved between the two runs: no proof of anything.
        if (got < part) return { bought: false, lost: null };
        const back = sold![2]!.ok ? amountIn(sold![3]) : 0n;
        return { bought: true, lost: back === 0n ? null : lost((spend * part) / got, back) };
      } catch (err) {
        if (brokeIt(err)) return { bought: false, lost: null };
        throw err;
      }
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
    async poolOf(id, search) {
      const [currency0, currency1, fee, tickSpacing, hooks] = await client.readContract({
        address: POSITION_MANAGER,
        abi: poolKeysAbi,
        functionName: "poolKeys",
        args: [id.slice(0, 52) as Hex],
      });
      if (tickSpacing !== 0) return { currency0, currency1, fee, tickSpacing, hooks };
      if (!search) return null;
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
      if (!made) return null;
      const { currency0: a, currency1: b, fee: f, tickSpacing: t, hooks: h } = made.args;
      return { currency0: a, currency1: b, fee: f, tickSpacing: t, hooks: h };
    },
  };
}
