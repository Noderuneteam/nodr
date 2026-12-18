import {
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  type Address,
  type Chain,
  type PrivateKeyAccount,
  type PublicClient,
} from "viem";
import { eip3009Abi, erc20TransferEvent, usdgTypedData } from "@noderune/chain";
import type { PayoutChain } from "./payout.js";
import { createAuthorizationSender } from "./sender.js";

const timeAbi = parseAbi(["function getCurrentBlockTimestamp() view returns (uint256)"]);

export function createPayoutChain(o: {
  client: PublicClient;
  chain: Chain;
  writeUrl: string;
  account: PrivateKeyAccount;
  usdg: Address;
  finality: "safe" | "latest";
  maxGasPrice: bigint;
}): PayoutChain {
  const { client, chain, account, usdg } = o;
  const sender = createAuthorizationSender(o);
  const multicall3 = chain.contracts?.multicall3?.address;
  if (!multicall3) throw new Error(`No multicall3 configured for chain ${chain.id}`);
  return {
    payer: account.address,
    float: () =>
      client.readContract({
        address: usdg,
        abi: eip3009Abi,
        functionName: "balanceOf",
        args: [account.address],
      }),
    async transferState(payer, nonce, txHash) {
      const final = await client.getBlock({ blockTag: o.finality });
      if (final.number === null) throw new Error("Provider returned a block without a number");
      const receipt = await client.getTransactionReceipt({ hash: txHash }).catch((err: unknown) => {
        if (err instanceof Error && err.name === "TransactionReceiptNotFoundError") return null;
        throw err;
      });
      // One call for both: an answer from a provider that is behind carries its old time with it.
      const [used, headTime] = await client.multicall({
        allowFailure: false,
        contracts: [
          { address: usdg, abi: eip3009Abi, functionName: "authorizationState", args: [payer, nonce] },
          { address: multicall3, abi: timeAbi, functionName: "getCurrentBlockTimestamp" },
        ],
      });
      // Another provider answered, from before the final block: its "unused" means nothing.
      if (headTime < final.timestamp) throw new Error("Provider is behind the final block");
      // A reused nonce does not revert on USDG: the transaction succeeds and moves nothing. Only its transfer is proof.
      const moved =
        receipt?.status === "success" &&
        receipt.blockNumber <= final.number &&
        parseEventLogs({
          abi: erc20TransferEvent,
          logs: receipt.logs.filter((l) => isAddressEqual(l.address, usdg)),
        }).some((l) => isAddressEqual(l.args.from, payer));
      return { landed: moved && used, finalTime: final.timestamp, headTime, used };
    },
    sign: async (a) => ({
      ...a,
      signature: await account.signTypedData(usdgTypedData(chain.id, usdg, { ...a, signature: "0x" })),
    }),
    simulate: sender.simulate,
    prepare: sender.prepare,
    broadcast: sender.broadcast,
    gasPriceAcceptable: sender.gasPriceAcceptable,
    now: async () => (await client.getBlock({ blockTag: "latest" })).timestamp,
  };
}
