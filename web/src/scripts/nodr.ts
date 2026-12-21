import { readContract, watchAsset } from "@wagmi/core";
import { erc20Abi, type Address } from "viem";
import { NODR } from "../lib/chain";
import { config } from "./kit";
import { onRobinhoodChain, WalletError } from "./wallet";

/** What a wallet holds at this moment, read from the chain. */
export const heldNow = (owner: string): Promise<bigint> =>
  readContract(config, { address: NODR, abi: erc20Abi, functionName: "balanceOf", args: [owner as Address] });

/** Asks the wallet to list the real token, so that a copy with the same name stands out. */
export async function listInWallet(owner: string): Promise<void> {
  await onRobinhoodChain(owner);
  try {
    await watchAsset(config, { type: "ERC20", options: { address: NODR, symbol: "NODR", decimals: 18 } });
  } catch {
    throw new WalletError("Your wallet didn’t add it. You can paste the address there yourself.");
  }
}
