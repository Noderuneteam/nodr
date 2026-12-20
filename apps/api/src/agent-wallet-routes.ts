import { encodeFunctionData, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import { agentPaymentTypedData, type AgentPayment } from "@noderune/chain";
import { normalizeDomain } from "@noderune/db";
import { checkTransaction, type Finding, type TxInput } from "@noderune/security";
import { addressField, readJson, type App, type RouteKit } from "./http.js";
import { checkDomainHost, jsonSafe, type SecurityDeps } from "./security-routes.js";

export const AGENT_PAYMENT_PATH = "/api/v1/agent-wallet/payment";
/** Long enough to send the payment, short enough that a check does not go stale. */
export const GUARD_SIGNATURE_SECONDS = 120;

export interface GuardDeps {
  address: Address;
  /** Null if our factory did not make this wallet. */
  readWallet(wallet: Address): Promise<{
    owner: Address;
    agent: Address;
    guard: Address;
    nonce: bigint;
  } | null>;
  sign(data: ReturnType<typeof agentPaymentTypedData>): Promise<Hex>;
}

const transferAbi = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);

const body = z.object({
  wallet: addressField,
  /** The zero address stands for ETH. */
  token: addressField,
  to: addressField,
  amount: z
    .string()
    .regex(/^[1-9]\d{0,38}$/)
    .transform(BigInt),
  /** The site that asked for the payment, if there is one. */
  site: z.string().min(1).max(2048).optional(),
  /** Addresses this agent paid before: a new one that only looks like one of them is refused. */
  known: z.array(addressField).max(100).optional(),
});

/**
 * The guard of agent wallets. A program has nobody to ask "are you sure?", so anything short of
 * ALLOW is refused. A signature is useless to anyone but the wallet's own agent (the contract
 * checks the sender), so this needs no session: it answers the same question as /check/tx.
 */
export function registerAgentWalletRoutes(
  app: App,
  kit: RouteKit,
  security: SecurityDeps | undefined,
  guard: GuardDeps | undefined,
  opts: { chainId: number; now(): Date },
): void {
  app.post(AGENT_PAYMENT_PATH, kit.limitIp("agent-payment", 30), async (c) => {
    if (!security || !guard) return c.json({ error: "guard_unavailable" }, 503);
    const b = body.parse(await readJson(c));
    const wallet = await guard.readWallet(b.wallet);
    if (!wallet) return c.json({ error: "unknown_wallet" }, 404);
    if (wallet.guard !== guard.address) return c.json({ error: "other_guard" }, 409);
    if (wallet.agent === zeroAddress) return c.json({ error: "agent_stopped" }, 409);

    const findings: Finding[] = [];
    if (b.site !== undefined) {
      const host = normalizeDomain(b.site);
      if (!host) return c.json({ error: "invalid_domain" }, 400);
      findings.push(...(await checkDomainHost(security, host)).findings);
    }
    const tx: TxInput =
      b.token === zeroAddress
        ? { from: b.wallet, to: b.to, value: b.amount }
        : {
            from: b.wallet,
            to: b.token,
            data: encodeFunctionData({ abi: transferAbi, functionName: "transfer", args: [b.to, b.amount] }),
          };
    const result = await checkTransaction(security, tx, {
      counterparties: [wallet.owner, ...(b.known ?? [])],
      delegateAllowlist: security.delegateAllowlist,
    });
    findings.push(...result.findings);
    if (result.verdict !== "ALLOW" || findings.some((f) => f.severity !== "info"))
      return c.json({ allowed: false, findings: jsonSafe(findings) as object[] });

    const payment: AgentPayment = {
      agent: wallet.agent,
      token: b.token,
      to: b.to,
      amount: b.amount,
      nonce: wallet.nonce,
      deadline: BigInt(Math.floor(opts.now().getTime() / 1000) + GUARD_SIGNATURE_SECONDS),
    };
    const signature = await guard.sign(agentPaymentTypedData(opts.chainId, b.wallet, payment));
    return c.json({
      allowed: true,
      findings: jsonSafe(findings) as object[],
      nonce: payment.nonce.toString(),
      deadline: payment.deadline.toString(),
      signature,
    });
  });
}
