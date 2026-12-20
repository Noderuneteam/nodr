import { getAddress, isAddress, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { agentWalletAbi, agentWalletFactoryAbi, type createChainClient } from "@noderune/chain";
import type { GuardDeps } from "./agent-wallet-routes.js";

const schema = z.object({
  /** AgentWalletFactory (contracts/src/AgentWallet.sol). Only wallets it made are answered. */
  AGENT_WALLET_FACTORY: z.string().default(""),
  /** Signs allowed payments. It holds no money and can move none by itself. */
  GUARD_PRIVATE_KEY: z.string().default(""),
});

/** Null when neither is set. Errors name the setting, never its value. */
export function loadGuard(
  client: Pick<ReturnType<typeof createChainClient>, "readContract">,
  env: Record<string, string | undefined> = process.env,
): (GuardDeps & { factory: Address }) | null {
  const { AGENT_WALLET_FACTORY: factoryRaw, GUARD_PRIVATE_KEY: key } = schema.parse(env);
  if (!factoryRaw && !key) return null;
  if (!isAddress(factoryRaw)) throw new Error("AGENT_WALLET_FACTORY is missing or not an address");
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("GUARD_PRIVATE_KEY is missing or malformed");
  const factory = getAddress(factoryRaw);
  const account = privateKeyToAccount(key as `0x${string}`);
  return {
    factory,
    address: account.address,
    async readWallet(wallet) {
      const ours = await client.readContract({
        address: factory,
        abi: agentWalletFactoryAbi,
        functionName: "isWallet",
        args: [wallet],
      });
      if (!ours) return null;
      const read = <N extends "owner" | "agent" | "guard" | "nonce">(functionName: N) =>
        client.readContract({ address: wallet, abi: agentWalletAbi, functionName });
      const [owner, agent, guard, nonce] = await Promise.all([
        read("owner"),
        read("agent"),
        read("guard"),
        read("nonce"),
      ]);
      return { owner, agent, guard, nonce } as Awaited<ReturnType<GuardDeps["readWallet"]>>;
    },
    sign: (data) => account.signTypedData(data),
  };
}
