import { decodeEventLog, isAddressEqual, toHex, type Address, type Hex, type PublicClient } from "viem";
import {
  agentWalletAbi,
  agentWalletFactoryAbi,
  erc20TransferEvent,
  getEthPriceMicro,
  paymentReceiverAbi,
} from "@noderune/chain";
import { settledBlock } from "../chain.js";
import type { PaymentLog, PaymentSource } from "./watcher.js";

const transferEvent = erc20TransferEvent[0];
const ethReceivedEvent = paymentReceiverAbi.find(
  (item): item is Extract<(typeof paymentReceiverAbi)[number], { type: "event"; name: "EthReceived" }> =>
    item.type === "event" && item.name === "EthReceived",
)!;

export type Finality = "safe" | "latest";

export interface ViemSourceOptions {
  /** One client per provider (see createPinnedClients). A tick uses exactly one of them. */
  clients: PublicClient[];
  receiver: Address;
  usdg: Address;
  weth: Address;
  pool: Address;
  /** Makes the agent wallets. Undefined only where there is none: then every payer counts for itself. */
  agentWalletFactory: Address | undefined;
  confirmations: number;
  /**
   * "safe": only blocks whose batch is posted to the parent chain, so a sequencer
   * reorg cannot undo a credited payment. "latest": head minus confirmations only
   * (faster, for testnet).
   */
  finality: Finality;
}

interface RawReceiptLog {
  address: Address;
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
  logIndex: Hex;
  transactionHash: Hex;
  blockNumber: Hex;
  removed?: boolean;
}

/** Reads payments with plain eth_getLogs; no debug or trace methods needed. */
export function createViemPaymentSource(o: ViemSourceOptions): PaymentSource {
  if (o.clients.length === 0) throw new Error("At least one RPC client is required");
  let index = 0;
  const client = () => o.clients[index % o.clients.length]!;
  // The owner of a wallet never changes. A "no" is not kept: the wallet may be made later.
  const owners = new Map<string, Address>();

  return {
    rotate() {
      index = (index + 1) % o.clients.length;
    },

    getTargetBlock: () => settledBlock(client(), o),

    async agentWalletOwner(address) {
      if (!o.agentWalletFactory) return null;
      const known = owners.get(address.toLowerCase());
      if (known) return known;
      const c = client();
      const ours = await c.readContract({
        address: o.agentWalletFactory,
        abi: agentWalletFactoryAbi,
        functionName: "isWallet",
        args: [address],
      });
      if (!ours) return null;
      const owner = await c.readContract({ address, abi: agentWalletAbi, functionName: "owner" });
      owners.set(address.toLowerCase(), owner);
      return owner;
    },

    async getPaymentLogs(fromBlock, toBlock) {
      const c = client();
      // A lagging node may clamp toBlock to its own head and return fewer logs
      // without an error. Make sure this node has the block before trusting it.
      await c.getBlock({ blockNumber: toBlock });

      const [eth, usdg] = await Promise.all([
        c.getLogs({ address: o.receiver, event: ethReceivedEvent, fromBlock, toBlock, strict: true }),
        c.getLogs({
          address: o.usdg,
          event: transferEvent,
          args: { to: o.receiver },
          fromBlock,
          toBlock,
          strict: true,
        }),
      ]);

      const out: PaymentLog[] = [];
      for (const l of eth) {
        if (l.blockNumber === null || l.transactionHash === null || l.logIndex === null) continue;
        out.push({
          kind: "ETH",
          emitter: l.address,
          beneficiary: l.args.beneficiary,
          amount: l.args.amount,
          blockNumber: l.blockNumber,
          txHash: l.transactionHash,
          logIndex: l.logIndex,
          removed: l.removed,
        });
      }
      for (const l of usdg) {
        if (l.blockNumber === null || l.transactionHash === null || l.logIndex === null) continue;
        // The topic filter already asks for `to == receiver`; check again in case a provider ignores it.
        if (!isAddressEqual(l.args.to, o.receiver)) continue;
        out.push({
          kind: "USDG",
          emitter: l.address,
          beneficiary: l.args.from,
          amount: l.args.value,
          blockNumber: l.blockNumber,
          txHash: l.transactionHash,
          logIndex: l.logIndex,
          removed: l.removed,
        });
      }
      return out;
    },

    async getPaymentLogsFromReceipts(block) {
      const receipts = (await client().request({
        method: "eth_getBlockReceipts" as never,
        params: [toHex(block)] as never,
      })) as Array<{ logs: RawReceiptLog[] }> | null;
      if (!receipts) throw new Error(`Provider has no receipts for block ${block}`);

      const out: PaymentLog[] = [];
      for (const r of receipts) {
        for (const l of r.logs) {
          if (l.topics.length === 0) continue;
          const base = {
            emitter: l.address,
            blockNumber: BigInt(l.blockNumber),
            txHash: l.transactionHash,
            logIndex: Number(BigInt(l.logIndex)),
            removed: l.removed ?? false,
          };
          if (isAddressEqual(l.address, o.receiver)) {
            try {
              const ev = decodeEventLog({
                abi: [ethReceivedEvent],
                topics: l.topics,
                data: l.data,
                strict: true,
              });
              out.push({ ...base, kind: "ETH", beneficiary: ev.args.beneficiary, amount: ev.args.amount });
            } catch {
              // Another event of the receiver contract.
            }
          } else if (isAddressEqual(l.address, o.usdg)) {
            try {
              const ev = decodeEventLog({
                abi: [transferEvent],
                topics: l.topics,
                data: l.data,
                strict: true,
              });
              if (isAddressEqual(ev.args.to, o.receiver)) {
                out.push({ ...base, kind: "USDG", beneficiary: ev.args.from, amount: ev.args.value });
              }
            } catch {
              // Not a Transfer (for example Approval).
            }
          }
        }
      }
      return out;
    },

    async sampleEthPrice() {
      const c = client();
      const head = await c.getBlockNumber({ cacheTime: 0 });
      const price = await getEthPriceMicro(c, {
        pool: o.pool,
        weth: o.weth,
        usdg: o.usdg,
        blockNumber: head,
      });
      return { blockNumber: head, priceMicro: price.micro };
    },
  };
}
