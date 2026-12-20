import { getBalance, readContract } from "@wagmi/core";
import { encodeFunctionData, erc20Abi, zeroAddress, type Address, type Hex } from "viem";
import { agentWalletAbi, agentWalletFactoryAbi } from "../../../packages/chain/src/agent-wallet";
import { AGENT_FACTORY, USDG } from "../lib/chain";
import { config } from "./kit";
import { landed, send, sendToken, WalletError } from "./wallet";

export interface Purse {
  token: Address;
  balance: bigint;
  perPayment: bigint;
  perDay: bigint;
  left: bigint;
}
export interface AgentWalletState {
  wallet: Address;
  agent: Address | null;
  /** Milliseconds. */
  until: number;
  /** The agent's own ETH, for network fees. */
  fees: bigint;
  usdg: Purse;
  eth: Purse;
}
export interface Limits {
  agent: Address;
  days: number;
  fees: bigint;
  usdg: { perPayment: bigint; perDay: bigint };
  eth: { perPayment: bigint; perDay: bigint };
}

export async function readAgentWallet(owner: string): Promise<AgentWalletState | null> {
  const wallet = await readContract(config, {
    address: AGENT_FACTORY,
    abi: agentWalletFactoryAbi,
    functionName: "walletOf",
    args: [owner as Address],
  });
  if (wallet === zeroAddress) return null;
  const at = { address: wallet, abi: agentWalletAbi } as const;
  const purse = async (token: Address): Promise<Purse> => {
    const [balance, [perPayment, perDay], left] = await Promise.all([
      token === zeroAddress
        ? getBalance(config, { address: wallet }).then((b) => b.value)
        : readContract(config, { address: token, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
      readContract(config, { ...at, functionName: "limits", args: [token] }),
      readContract(config, { ...at, functionName: "leftToday", args: [token] }),
    ]);
    return { token, balance, perPayment, perDay, left };
  };
  const [agent, until, usdg, eth] = await Promise.all([
    readContract(config, { ...at, functionName: "agent" }),
    readContract(config, { ...at, functionName: "agentUntil" }),
    purse(USDG),
    purse(zeroAddress),
  ]);
  const has = agent !== zeroAddress;
  return {
    wallet,
    agent: has ? agent : null,
    until: Number(until) * 1000,
    fees: has ? (await getBalance(config, { address: agent })).value : 0n,
    usdg,
    eth,
  };
}

async function done(hash: Hex): Promise<void> {
  const ok = await landed(hash);
  if (ok === false) throw new WalletError("The transaction failed on the chain. Nothing was changed.");
  if (ok === null)
    throw new WalletError("It was sent, but is not confirmed yet. Reload this page in a minute.", true);
}

export const createAgentWallet = async (who: string) =>
  done(
    await send(who, {
      to: AGENT_FACTORY,
      data: encodeFunctionData({ abi: agentWalletFactoryAbi, functionName: "create" }),
    }),
  );

/** The agent, its time and its limits in one transaction. The ETH for its fees goes straight to it. */
export const setUpAgent = async (who: string, wallet: Address, l: Limits) =>
  done(
    await send(who, {
      to: wallet,
      value: l.fees,
      data: encodeFunctionData({
        abi: agentWalletAbi,
        functionName: "setUp",
        args: [
          l.agent,
          BigInt(Math.floor(Date.now() / 1000) + l.days * 86_400),
          l.fees,
          [USDG, zeroAddress],
          [l.usdg, l.eth],
        ],
      }),
    }),
  );

export const stopAgent = async (who: string, wallet: Address) =>
  done(
    await send(who, {
      to: wallet,
      data: encodeFunctionData({ abi: agentWalletAbi, functionName: "setAgent", args: [zeroAddress, 0n] }),
    }),
  );

export const addMoney = async (who: string, wallet: Address, token: Address, value: bigint) =>
  done(
    token === zeroAddress
      ? await send(who, { to: wallet, value })
      : await sendToken(who, { token, to: wallet, value }),
  );

export const takeOut = async (who: string, wallet: Address, token: Address, value: bigint) =>
  done(
    await send(who, {
      to: wallet,
      data: encodeFunctionData({
        abi: agentWalletAbi,
        functionName: "withdraw",
        args: [token, who as Address, value],
      }),
    }),
  );
