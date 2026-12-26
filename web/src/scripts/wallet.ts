import {
  disconnect,
  getAccount,
  reconnect,
  sendTransaction,
  signMessage,
  signTypedData,
  switchChain,
  watchAccount,
} from "@wagmi/core";
import { bytesToHex, encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { usdgTypedData } from "../../../packages/chain/src/authorization";
import { robinhood } from "../../../packages/chain/src/chains";
import { config, kitReady } from "./kit";
import { SignInError } from "./signin";

export { onKitClosed as onClosed, openKit as openList } from "./kit";

/** Connects to a wallet that has already agreed, without asking it again. */
async function restore(id: string): Promise<void> {
  await kitReady;
  // Extensions can be a moment late after a page loads, and late again to say that they know this site.
  const start = Date.now();
  for (; Date.now() - start < 3_000; await new Promise((r) => setTimeout(r, 50))) {
    // Wallets that aren't installed can carry the same id, so the first match need not be the one.
    // The kit has its own ids for well-known wallets, and keeps the wallet's own name beside them.
    const same = config.connectors.filter((c) => {
      const { rdns, rkDetails } = c as { rdns?: string | readonly string[]; rkDetails?: { rdns?: string } };
      return c.id === id || [rdns, rkDetails?.rdns].flat().includes(id);
    });
    for (const connector of same) if ((await reconnect(config, { connectors: [connector] })).length) return;
    if (same.length && Date.now() - start > 1_000) return;
  }
}

/** Done once the connection of the last page, or the one just made without the kit, is picked up. */
let settled = (async () => {
  const last = await config.storage?.getItem("recentConnectorId");
  if (last) await restore(last);
})().catch(() => undefined);

/** Takes over a wallet that was connected without the kit. Returns the address it gives, if it does. */
export async function adopt(id: string): Promise<string | null> {
  settled = settled
    .then(() => (getAccount(config).status === "connected" ? undefined : restore(id)))
    .catch(() => undefined);
  await settled;
  return getAccount(config).address ?? null;
}

/** Tells the current address, then every change: another account picked, or the wallet gone. */
export function onWallet(tell: (address: string | null) => void): void {
  void settled.then(() => {
    const now = () => {
      const c = getAccount(config);
      // While an earlier connection is being restored there is nothing to say yet.
      if (c.status === "connected") tell(c.address);
      else if (c.status === "disconnected") tell(null);
    };
    watchAccount(config, { onChange: now });
    now();
  });
}

/** Has the connected wallet sign a text message. */
export const signText = (address: string) => async (message: string) => {
  await settled;
  if (getAccount(config).status !== "connected")
    throw new SignInError("Your wallet did not answer. Disconnect it here, then connect it again.");
  return signMessage(config, { account: address as Address, message });
};

export class WalletError extends Error {
  constructor(
    message: string,
    /** The wallet gave no clear answer: the transaction may be out. */
    readonly unsure = false,
  ) {
    super(message);
  }
}

/** Wallets refuse to sign for another network than the one they are on. */
export async function onRobinhoodChain(who: string): Promise<Address> {
  await settled;
  const c = getAccount(config);
  if (c.status !== "connected" || c.address.toLowerCase() !== who.toLowerCase())
    throw new WalletError("Your wallet is not connected any more. Connect it again.");
  if (c.chainId !== robinhood.id) {
    try {
      await switchChain(config, { chainId: robinhood.id });
    } catch {
      throw new WalletError("Switch your wallet to Robinhood Chain, then try again.");
    }
  }
  return c.address;
}

/** Sends a transaction from the visitor's own wallet. The wallet works out the fee and asks them. */
export async function send(who: string, tx: { to: Address; value?: bigint; data?: Hex }): Promise<Hex> {
  const account = await onRobinhoodChain(who);
  try {
    return await sendTransaction(config, { account, chainId: robinhood.id, gas: null, ...tx });
  } catch (err) {
    if (refused(err)) throw new WalletError("You declined it in your wallet. Nothing was sent.");
    throw new WalletError(
      "Your wallet reported a problem. Look at its history first: if the transaction is there, it went out, and trying again would send it twice. If it isn’t, check that you have enough for the amount and the network fee.",
      true,
    );
  }
}

/** A plain token transfer. Wallets show it as a payment, not as a permission. */
export const sendToken = (who: string, t: { token: Address; to: Address; value: bigint }): Promise<Hex> =>
  send(who, {
    to: t.token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [t.to, t.value] }),
  });

/** Waits until the visitor's own wallet sees the transaction on chain. Null when it cannot tell. */
export async function landed(hash: Hex): Promise<boolean | null> {
  const provider = (await getAccount(config)
    .connector?.getProvider()
    .catch(() => null)) as { request(a: { method: string; params: unknown[] }): Promise<unknown> } | null;
  if (!provider) return null;
  for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 1500))) {
    const r = (await provider
      .request({ method: "eth_getTransactionReceipt", params: [hash] })
      .catch(() => null)) as { status?: string } | null;
    if (r?.status) return BigInt(r.status) === 1n;
  }
  return null;
}

/** What `spender` may still take, asked from the token itself. Null: no usable answer. */
export async function allowance(token: Address, owner: Address, spender: Address): Promise<bigint | null> {
  try {
    const provider = (await getAccount(config).connector?.getProvider()) as
      { request(a: { method: string; params: unknown[] }): Promise<unknown> } | undefined;
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
    const out = await provider?.request({ method: "eth_call", params: [{ to: token, data }, "latest"] });
    return typeof out === "string" && /^0x[0-9a-f]{64}$/i.test(out) ? BigInt(out) : null;
  } catch {
    return null;
  }
}

const refused = (err: unknown): boolean => {
  for (
    let e = err as { code?: unknown; name?: unknown; cause?: unknown } | undefined, i = 0;
    e && i < 6;
    e = e.cause as typeof e, i++
  ) {
    if (e.code === 4001 || e.name === "UserRejectedRequestError") return true;
  }
  return false;
};

/** A signed permission to move exactly this much USDG to the receiver, once, within the hour. */
export async function signTopup(who: string, t: { usdg: Address; receiver: Address; value: bigint }) {
  const from = await onRobinhoodChain(who);
  const a = {
    from,
    to: t.receiver,
    value: t.value,
    validAfter: 0n,
    validBefore: BigInt(Math.floor(Date.now() / 1000) + 3600),
    nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  let signature: Hex;
  try {
    signature = await signTypedData(config, {
      account: from,
      ...usdgTypedData(robinhood.id, t.usdg, { ...a, signature: "0x" }),
    });
  } catch (err) {
    throw new WalletError(
      refused(err)
        ? "You declined it in your wallet. Nothing was taken."
        : "Your wallet could not sign this. Send the USDG yourself instead.",
    );
  }
  return {
    ...a,
    value: a.value.toString(),
    validAfter: "0",
    validBefore: a.validBefore.toString(),
    signature,
  };
}

export const leaveWallet = async () => {
  // A connection still being picked up would come back right after.
  await settled;
  await disconnect(config);
};
