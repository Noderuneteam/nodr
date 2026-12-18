import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Chain,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
} from "viem";
import {
  eip3009Abi,
  simulateAuthorization,
  transferWithAuthorizationArgs,
  type UsdgAuthorization,
} from "@noderune/chain";
import { safeErrorText } from "../runtime.js";

/** Submits USDG authorizations from a gas-paying key. Shared by the settler and the payout worker. */
export function createAuthorizationSender(o: {
  client: PublicClient;
  chain: Chain;
  writeUrl: string;
  account: PrivateKeyAccount;
  usdg: Address;
  maxGasPrice: bigint;
}) {
  const { client, chain, account, usdg } = o;
  // Signing only; no retries on the write path, so a send is never silently repeated.
  const transport = http(o.writeUrl, { retryCount: 0, timeout: 15_000 });
  const wallet = createWalletClient({ account, chain, transport });
  const writer = createPublicClient({ chain, transport });
  /** The last transaction a node took from us. Its count can lag by a moment, and two transactions with one number cancel each other. */
  let last: { nonce: number; at: number } | null = null;
  const numbers = new Map<Hex, number>();
  return {
    simulate: (a: UsdgAuthorization) => simulateAuthorization(client, usdg, a, account.address),
    /** Judged by the fee `prepare` would offer, which is higher than the gas price of this moment. */
    async gasPriceAcceptable(): Promise<boolean> {
      const fees = await client.estimateFeesPerGas();
      return fees.maxFeePerGas <= o.maxGasPrice;
    },
    async prepare(a: UsdgAuthorization): Promise<{ hash: Hex; raw: Hex }> {
      const pending = await writer.getTransactionCount({ address: account.address, blockTag: "pending" });
      // Only for a short while: if that transaction was dropped, its number has to be used again.
      const nonce = last && Date.now() - last.at < 30_000 ? Math.max(pending, last.nonce + 1) : pending;
      const request = await wallet.prepareTransactionRequest({
        nonce,
        to: usdg,
        data: encodeFunctionData({
          abi: eip3009Abi,
          functionName: "transferWithAuthorization",
          args: transferWithAuthorizationArgs(a),
        }),
        chain,
      });
      const fee = request.maxFeePerGas ?? request.gasPrice ?? 0n;
      if (fee > o.maxGasPrice) throw new Error("The network fee rose above the limit");
      const raw = await account.signTransaction(request as Parameters<typeof account.signTransaction>[0]);
      numbers.clear();
      numbers.set(raw, nonce);
      return { hash: keccak256(raw), raw };
    },
    async broadcast(raw: Hex): Promise<void> {
      const known = (err: unknown) =>
        /already known|known transaction|already imported/i.test(safeErrorText(err));
      try {
        // The node that gave the number gets the transaction first.
        await writer.sendRawTransaction({ serializedTransaction: raw });
      } catch (err) {
        // The transaction reached a node earlier (for example through a retry): that is a success.
        if (!known(err)) {
          await client.sendRawTransaction({ serializedTransaction: raw }).catch((again: unknown) => {
            if (!known(again)) throw err;
          });
        }
      }
      const nonce = numbers.get(raw);
      if (nonce !== undefined) last = { nonce, at: Date.now() };
    },
    async receipt(hash: Hex, waitMs: number): Promise<"success" | "reverted" | null> {
      try {
        const r =
          waitMs > 0
            ? await client.waitForTransactionReceipt({ hash, timeout: waitMs })
            : await client.getTransactionReceipt({ hash });
        return r.status === "success" ? "success" : "reverted";
      } catch (err) {
        if (err instanceof WaitForTransactionReceiptTimeoutError) return null;
        if (err instanceof Error && err.name === "TransactionReceiptNotFoundError") return null;
        throw err;
      }
    },
  };
}
