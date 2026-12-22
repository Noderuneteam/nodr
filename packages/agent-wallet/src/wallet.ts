import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  InsufficientFundsError,
  isAddress,
  keccak256,
  parseUnits,
  TransactionReceiptNotFoundError,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { agentWalletAbi, agentWalletFactoryAbi } from "../../chain/src/agent-wallet.js";

const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
/** Takes payments for balances on noderune.com. */
export const RECEIVER = getAddress("0x19f300DC56414F80A57d1a3822d382a27536d46e");
/** Made every agent wallet. Only payments from those are known to belong to somebody's balance. */
const FACTORY = getAddress("0x812c173EE5CBCfB990463ce176c0b9a7AFBFCA3D");
/** Less than this is never added to a balance. */
const LEAST_TOP_UP = { USDG: 10_000n, ETH: 10n ** 13n } as const;
const MOST_KNOWN = 100;

/** Something the person or the agent can act on. Anything else is a bug or a lost connection. */
export class WalletError extends Error {}

export interface Options {
  /** Folder for the agent's key and the wallet's address. */
  home: string;
  rpcUrl: string;
  apiUrl: string;
  /** Another factory, for tests on a chain of one's own. */
  factory?: Address;
  fetch?: typeof fetch;
}

interface Saved {
  wallet?: Address;
  /** Who this agent paid before, newest last. Sent to the guard to spot look-alikes. */
  known: Address[];
  /** A payment that was sent and whose end this agent has not heard yet. */
  sent?: { hash: Hex; what: string; to: Address; deadline: number };
}

export interface Payment {
  amount: string;
  /** USDG, ETH or the address of a token. */
  currency: string;
  to: string;
  site?: string;
}

/** What a refused payment means, in words. The numbers are added by `pay`. */
const REFUSALS: Record<string, string> = {
  NotAgent: "This machine is not the agent of that wallet any more. The owner can set it again.",
  AgentExpired: "The time the owner gave this agent is over. The owner can extend it.",
  RecipientNotListed: "The owner only allows listed addresses, and this one is not listed.",
  SignatureExpired: "The check took too long. Try again.",
  BadGuardSignature: "Another payment went first. Try again.",
  TransferFailed: "The token refused the transfer. Is there enough in the wallet?",
};

export function openWallet(opts: Options) {
  const keyFile = join(opts.home, "agent.key");
  const savedFile = join(opts.home, "wallet.json");
  const chain = defineChain({
    id: 4663,
    name: "Robinhood Chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [opts.rpcUrl] } },
  });
  const transport = http(undefined, { timeout: 20_000, retryCount: 3 });
  const client = createPublicClient({ chain, transport });
  let queue: Promise<unknown> = Promise.resolve();

  /** Made on this machine the first time, and never sent anywhere. */
  function account(): PrivateKeyAccount {
    const read = () => privateKeyToAccount(readFileSync(keyFile, "utf8").trim() as Hex);
    try {
      return read();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT")
        throw new WalletError(`${keyFile} cannot be read. Move it away to start with a new agent address.`);
    }
    mkdirSync(opts.home, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(keyFile, `${generatePrivateKey()}\n`, { mode: 0o600, flag: "wx" });
    } catch (err) {
      // Two starts at once: the first one's key counts.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    return read();
  }

  function saved(): Saved {
    try {
      const s = JSON.parse(readFileSync(savedFile, "utf8")) as Partial<Saved>;
      return {
        ...(s.wallet ? { wallet: getAddress(s.wallet) } : {}),
        known: s.known ?? [],
        ...(s.sent ? { sent: s.sent } : {}),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { known: [] };
      throw new WalletError(`${savedFile} cannot be read. Delete it and run "wallet use" again.`);
    }
  }
  const save = (s: Saved) => {
    mkdirSync(opts.home, { recursive: true, mode: 0o700 });
    writeFileSync(savedFile, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  };

  const read = <N extends "agent" | "agentUntil" | "owner" | "listedOnly">(
    wallet: Address,
    functionName: N,
  ) => client.readContract({ address: wallet, abi: agentWalletAbi, functionName });

  function walletAddress(): Address {
    const { wallet } = saved();
    if (!wallet)
      throw new WalletError(
        `No wallet yet. This agent's address is ${account().address}. Put it in at https://noderune.com/agents, then run: wallet use <the wallet's address>`,
      );
    return wallet;
  }

  async function currencyOf(name: string): Promise<{ token: Address; symbol: string; decimals: number }> {
    if (name.toUpperCase() === "ETH") return { token: zeroAddress, symbol: "ETH", decimals: 18 };
    if (name.toUpperCase() === "USDG") return { token: USDG, symbol: "USDG", decimals: 6 };
    if (!isAddress(name, { strict: false }) || getAddress(name) === zeroAddress)
      throw new WalletError(`Unknown currency "${name}". Use USDG, ETH or the address of a token.`);
    const token = getAddress(name);
    const decimals = await client
      .readContract({ address: token, abi: erc20Abi, functionName: "decimals" })
      .catch(() => {
        throw new WalletError(`${token} does not answer like a token.`);
      });
    // The address, not the name the token gives itself: anyone can call a token USDG.
    return { token, symbol: token, decimals };
  }

  async function use(address: string) {
    if (!isAddress(address, { strict: false })) throw new WalletError("That is not an address.");
    const wallet = getAddress(address);
    const me = account().address;
    const agent = await read(wallet, "agent").catch(() => {
      throw new WalletError(
        `${wallet} is not an agent wallet. Copy the address from https://noderune.com/agents.`,
      );
    });
    if (agent !== me)
      throw new WalletError(
        `That wallet has another agent. Set ${me} as its agent at https://noderune.com/agents.`,
      );
    save({ ...saved(), wallet });
    return status();
  }

  async function status() {
    const wallet = walletAddress();
    const me = account().address;
    const of = async (token: Address, decimals: number) => {
      const [limit, left, balance] = await Promise.all([
        client.readContract({ address: wallet, abi: agentWalletAbi, functionName: "limits", args: [token] }),
        client.readContract({
          address: wallet,
          abi: agentWalletAbi,
          functionName: "leftToday",
          args: [token],
        }),
        token === zeroAddress
          ? client.getBalance({ address: wallet })
          : client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
      ]);
      return {
        balance: formatUnits(balance, decimals),
        mostPerPayment: formatUnits(limit[0], decimals),
        leftToday: formatUnits(left, decimals),
      };
    };
    const [agent, until, listedOnly, gas, usdg, eth] = await Promise.all([
      read(wallet, "agent"),
      read(wallet, "agentUntil"),
      read(wallet, "listedOnly"),
      client.getBalance({ address: me }),
      of(USDG, 6),
      of(zeroAddress, 18),
    ]);
    return {
      wallet,
      agent: me,
      mayPay: agent === me && Number(until) * 1000 > Date.now(),
      until: until > 8_640_000_000_000n ? "no end" : new Date(Number(until) * 1000).toISOString(),
      onlyListedAddresses: listedOnly,
      paymentOnItsWay: saved().sent ?? null,
      ethForNetworkFees: formatUnits(gas, 18),
      USDG: usdg,
      ETH: eth,
    };
  }

  const paidNow = (s: Saved, to: Address): Saved => ({
    wallet: s.wallet!,
    known: [...s.known.filter((a) => a !== to), to].slice(-MOST_KNOWN),
  });

  /**
   * Whoever asks again after a lost answer must not pay twice. So the end of an earlier payment is told
   * first, and a new one waits until the earlier one is on the chain or can no longer get there.
   */
  async function settleEarlier(): Promise<void> {
    const s = saved();
    if (!s.sent) return;
    const { hash, what, to, deadline } = s.sent;
    const receipt = await client.getTransactionReceipt({ hash }).catch((err: unknown) => {
      if (err instanceof TransactionReceiptNotFoundError) return null;
      throw err;
    });
    if (receipt?.status === "success") {
      save(paidNow(s, to));
      throw new WalletError(
        `Nothing new was paid. Your earlier payment of ${what} to ${to} did go through, as ${hash}. Pay again only if you want to pay a second time.`,
      );
    }
    // The contract refuses a payment after its deadline, so one that is not there by then never comes.
    if (!receipt && Number((await client.getBlock()).timestamp) <= deadline)
      throw new WalletError(
        `Nothing new was paid. Your earlier payment of ${what} to ${to} is still on its way, as ${hash}. Try again in two minutes.`,
      );
    save({ wallet: s.wallet!, known: s.known });
  }

  async function payOne(p: Payment) {
    const wallet = walletAddress();
    const signer = account();
    await settleEarlier();
    if (!isAddress(p.to)) throw new WalletError(`"${p.to}" is not an address, or a letter in it is wrong.`);
    const to = getAddress(p.to);
    const { token, symbol, decimals } = await currencyOf(p.currency);
    if (!/^\d{1,30}(\.\d+)?$/.test(p.amount))
      throw new WalletError("Write the amount as a number, like 2.50.");
    if ((p.amount.split(".")[1]?.length ?? 0) > decimals)
      throw new WalletError(`${symbol} has at most ${decimals} decimals.`);
    const amount = parseUnits(p.amount, decimals);
    if (amount === 0n) throw new WalletError("The amount is zero.");

    const s = saved();
    const res = await (opts.fetch ?? fetch)(`${opts.apiUrl}/api/v1/agent-wallet/payment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        wallet,
        token,
        to,
        amount: amount.toString(),
        known: s.known,
        ...(p.site ? { site: p.site } : {}),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const answer = (await res.json().catch(() => ({}))) as {
      error?: string;
      allowed?: boolean;
      findings?: { severity: string; message: string }[];
      deadline?: string;
      signature?: Hex;
    };
    if (!res.ok)
      throw new WalletError(
        res.status === 429
          ? "Too many payments in a short time. Wait a minute."
          : `The check could not run, so nothing was paid (${answer.error ?? res.status}).`,
      );
    if (!answer.allowed || !answer.signature || !answer.deadline) {
      const why = (answer.findings ?? []).filter((f) => f.severity !== "info").map((f) => f.message);
      throw new WalletError(`Refused by the check. Nothing was paid. ${why.join(" ")}`.trim());
    }

    const signed = createWalletClient({ account: signer, chain, transport });
    const call = {
      account: signer,
      address: wallet,
      abi: agentWalletAbi,
      functionName: "pay",
      args: [token, to, amount, BigInt(answer.deadline), answer.signature],
    } as const;
    let raw: Hex;
    try {
      await client.simulateContract(call);
      const ready = await signed.prepareTransactionRequest({
        account: signer,
        chain,
        to: wallet,
        data: encodeFunctionData(call),
      });
      raw = await signed.signTransaction(ready);
    } catch (err) {
      throw inWords(err, symbol, decimals, signer.address);
    }
    // Written down before it is sent: from here on the payment may happen, whatever we hear.
    const hash = keccak256(raw);
    save({ ...s, sent: { hash, what: `${p.amount} ${symbol}`, to, deadline: Number(answer.deadline) } });
    const receipt = await client
      .sendRawTransaction({ serializedTransaction: raw })
      .then(() => client.waitForTransactionReceipt({ hash, timeout: 120_000 }))
      .catch(() => {
        throw new WalletError(
          `Sent as ${hash}, but not confirmed yet. It may still go through. Look at the wallet's status before you pay again.`,
        );
      });
    if (receipt.status !== "success") {
      save(s);
      throw new WalletError(`The payment failed on the chain and nothing was paid. Transaction ${hash}`);
    }
    save(paidNow(s, to));
    return { paid: p.amount, currency: symbol, to, transaction: hash };
  }

  /** Pay from the wallet into the owner's balance on noderune.com, which pays for machines and answers. */
  async function topUp(amount: string, currency: string) {
    const symbol = currency.toUpperCase();
    if (symbol !== "USDG" && symbol !== "ETH") throw new WalletError("Top up with USDG or ETH.");
    const wallet = walletAddress();
    if (/^\d{1,30}(\.\d+)?$/.test(amount)) {
      const least = LEAST_TOP_UP[symbol];
      const decimals = symbol === "USDG" ? 6 : 18;
      if (parseUnits(amount, decimals) < least)
        throw new WalletError(`The least you can top up is ${formatUnits(least, decimals)} ${symbol}.`);
    }
    const ours = await client.readContract({
      address: opts.factory ?? FACTORY,
      abi: agentWalletFactoryAbi,
      functionName: "isWallet",
      args: [wallet],
    });
    if (!ours)
      throw new WalletError(
        "This wallet was not made at https://noderune.com/agents, so a top-up could not be added to anyone's balance. Nothing was paid.",
      );
    const owner = await read(wallet, "owner");
    const paid = await pay({ amount, currency: symbol, to: RECEIVER });
    return {
      ...paid,
      addedToTheBalanceOf: owner,
      when: "Once the chain says it is final, usually within 15 minutes.",
    };
  }

  /** One at a time: each payment has a number, and the guard signs for that number. */
  function pay(p: Payment): ReturnType<typeof payOne> {
    const next = queue.then(() => payOne(p));
    queue = next.catch(() => undefined);
    return next;
  }

  return { address: () => account().address, use, status, pay, topUp };
}

function inWords(err: unknown, symbol: string, decimals: number, agent: Address): unknown {
  if (!(err instanceof BaseError)) return err;
  const reverted = err.walk(
    (e) => e instanceof ContractFunctionRevertedError,
  ) as ContractFunctionRevertedError | null;
  const name = reverted?.data?.errorName;
  if (name === "OverPaymentLimit" || name === "OverDailyLimit") {
    const most = formatUnits(reverted!.data!.args![0] as bigint, decimals);
    return new WalletError(
      name === "OverPaymentLimit"
        ? `Over the owner's limit: at most ${most} ${symbol} per payment.`
        : `Over the owner's daily limit: ${most} ${symbol} left today (UTC).`,
    );
  }
  if (name && REFUSALS[name]) return new WalletError(REFUSALS[name]);
  if (err.walk((e) => e instanceof InsufficientFundsError))
    return new WalletError(`The agent has no ETH for the network fee. Send a little ETH to ${agent}.`);
  return err;
}

export type AgentWallet = ReturnType<typeof openWallet>;
