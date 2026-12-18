import type { Address, PublicClient } from "viem";
import { erc20TransferEvent, paymentReceiverAbi } from "./abi.js";

const transferEvent = erc20TransferEvent[0];
const ethReceivedEvent = paymentReceiverAbi.find(
  (item): item is Extract<(typeof paymentReceiverAbi)[number], { type: "event"; name: "EthReceived" }> =>
    item.type === "event" && item.name === "EthReceived",
)!;

export interface SeenPayment {
  asset: "ETH" | "USDG";
  txHash: `0x${string}`;
  logIndex: number;
  blockNumber: bigint;
  amountRaw: bigint;
}

/**
 * Payments by one account that are on-chain but not final yet (between the safe
 * block and the head). For display only: "payment seen, confirming". Credit still
 * comes only from the watcher, once the block is safe.
 */
export async function findUnconfirmedPayments(
  client: PublicClient,
  o: { receiver: Address; usdg: Address; payer: Address; maxLookbackBlocks: bigint; windowBlocks?: bigint },
): Promise<{ payments: SeenPayment[]; safeBlock: bigint; headBlock: bigint }> {
  const [head, safe] = await Promise.all([
    client.getBlockNumber({ cacheTime: 0 }),
    client.getBlock({ blockTag: "safe" }),
  ]);
  const safeBlock = safe.number ?? 0n;
  const floor = head > o.maxLookbackBlocks ? head - o.maxLookbackBlocks : 0n;
  const fromBlock = safeBlock + 1n > floor ? safeBlock + 1n : floor;
  return { payments: await scan(client, { ...o, fromBlock, head }), safeBlock, headBlock: head };
}

/** Every payment by anyone after a block. Throws when that is too far back to be sure nothing was missed. */
export async function findPaymentsAfter(
  client: PublicClient,
  o: { receiver: Address; usdg: Address; after: bigint; maxBlocks: bigint },
): Promise<SeenPayment[]> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  if (head - o.after > o.maxBlocks) throw new Error("too many blocks to read");
  return scan(client, { ...o, fromBlock: o.after + 1n, head });
}

async function scan(
  client: PublicClient,
  o: {
    receiver: Address;
    usdg: Address;
    payer?: Address;
    fromBlock: bigint;
    head: bigint;
    windowBlocks?: bigint;
  },
): Promise<SeenPayment[]> {
  const { fromBlock, head } = o;
  // Providers cap eth_getLogs ranges; read in windows.
  const window = o.windowBlocks ?? 2_000n;
  const eth = [];
  const usdg = [];
  for (let start = fromBlock; start <= head; start += window) {
    const end = start + window - 1n > head ? head : start + window - 1n;
    const [e, u] = await Promise.all([
      client.getLogs({
        address: o.receiver,
        event: ethReceivedEvent,
        args: o.payer ? { beneficiary: o.payer } : {},
        fromBlock: start,
        toBlock: end,
        strict: true,
      }),
      client.getLogs({
        address: o.usdg,
        event: transferEvent,
        args: { ...(o.payer ? { from: o.payer } : {}), to: o.receiver },
        fromBlock: start,
        toBlock: end,
        strict: true,
      }),
    ]);
    eth.push(...e);
    usdg.push(...u);
  }
  const payments: SeenPayment[] = [];
  for (const l of eth) {
    if (l.blockNumber === null || l.transactionHash === null || l.logIndex === null) continue;
    payments.push({
      asset: "ETH",
      txHash: l.transactionHash,
      logIndex: l.logIndex,
      blockNumber: l.blockNumber,
      amountRaw: l.args.amount,
    });
  }
  for (const l of usdg) {
    if (l.blockNumber === null || l.transactionHash === null || l.logIndex === null) continue;
    payments.push({
      asset: "USDG",
      txHash: l.transactionHash,
      logIndex: l.logIndex,
      blockNumber: l.blockNumber,
      amountRaw: l.args.value,
    });
  }
  payments.sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1,
  );
  return payments;
}
