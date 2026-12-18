import { encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from "viem";
import { classifyCode, findLookalike } from "./address.js";
import { decodeCall, isUnlimited } from "./decode-call.js";
import { decodeTypedData, type TypedDataInput } from "./decode-typed.js";
import type {
  Action,
  AddressInfo,
  ApprovalChange,
  AssetChange,
  CheckOptions,
  CheckResult,
  Finding,
  SecurityChain,
  SimulationResult,
  ThreatLookup,
  Verdict,
} from "./types.js";

/** Permits that stay valid longer than this get a warning. */
const LONG_LIVED_SECONDS = 30n * 24n * 3600n;
const MAX_CLASSIFY = 24;
const MAX_MULTIPLIER_READS = 8;

export interface TxInput {
  from: Address;
  to?: Address;
  value?: bigint;
  data?: Hex;
  authorizationList?: { chainId: bigint; address: Address; nonce: bigint }[];
}

export interface EngineDeps {
  chain: SecurityChain;
  threats: ThreatLookup;
  /** Unix seconds; injectable for tests. */
  now?: () => bigint;
}

export function verdictOf(findings: Finding[]): Verdict {
  if (findings.some((f) => f.severity === "block")) return "BLOCK";
  if (findings.some((f) => f.severity === "warn")) return "WARN";
  return "ALLOW";
}

class Collector {
  readonly findings: Finding[] = [];
  private readonly seen = new Set<string>();
  add(f: Finding) {
    const key = `${f.code}:${JSON.stringify(f.evidence ?? {})}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.findings.push(f);
  }
  /** Fail closed: a check that cannot run blocks instead of passing. */
  unavailable(what: string) {
    this.add({
      code: "CHECK_UNAVAILABLE",
      severity: "block",
      message: `Could not complete the ${what} check. Do not sign until it can be checked.`,
      evidence: { check: what },
    });
  }
}

/** Shared state for one check: address classifications and threat lookups, each fetched once. */
class Context {
  private readonly infos = new Map<Address, AddressInfo>();
  constructor(
    readonly deps: EngineDeps,
    readonly opts: CheckOptions,
    readonly out: Collector,
  ) {}

  now(): bigint {
    return this.deps.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
  }

  async classify(addresses: Address[]): Promise<Map<Address, AddressInfo>> {
    const unknown = [...new Set(addresses.map((a) => getAddress(a)))].filter((a) => !this.infos.has(a));
    if (unknown.length > MAX_CLASSIFY) this.out.unavailable("address");
    const todo = unknown.slice(0, MAX_CLASSIFY);
    const results = await Promise.allSettled(
      todo.map(async (a) => classifyCode(a, await this.deps.chain.getCode(a))),
    );
    results.forEach((r, i) => {
      if (r.status === "fulfilled") this.infos.set(todo[i]!, r.value);
    });
    if (results.some((r) => r.status === "rejected")) this.out.unavailable("address");
    return this.infos;
  }

  async threats(addresses: Address[]): Promise<void> {
    const unique = [...new Set(addresses.map((a) => getAddress(a)))];
    if (unique.length === 0) return;
    let listed: Map<Address, string>;
    try {
      listed = await this.deps.threats.listedAddresses(unique);
    } catch {
      this.out.unavailable("threat list");
      return;
    }
    for (const [a, reason] of listed) {
      this.out.add({
        code: "LISTED_THREAT",
        severity: "block",
        message: `${a} is on the Collective Immunity threat list (${reason}).`,
        evidence: { address: a, reason },
      });
    }
  }

  lookalikes(candidates: Address[], own: Address | undefined) {
    const known = [...(this.opts.counterparties ?? []), ...(own ? [own] : [])];
    for (const c of candidates) {
      const imitated = findLookalike(c, known);
      if (imitated) {
        this.out.add({
          code: "LOOKALIKE_ADDRESS",
          severity: "block",
          message: `${c} looks like ${imitated}, an address you know, but it is a different address. This is how address poisoning works.`,
          evidence: { address: c, imitates: imitated },
        });
      }
    }
  }

  isAllowedDelegate(a: Address): boolean {
    return (this.opts.delegateAllowlist ?? []).some((x) => x.toLowerCase() === a.toLowerCase());
  }
}

interface Grant {
  token: Address;
  spender: Address;
  amount: bigint;
  unlimited: boolean;
  /** Unix seconds when the grant stops working, if it has an end. */
  until?: bigint;
  forAll?: boolean;
}

/** Spenders, operators and permit recipients that an action hands control to. */
function grantsOf(actions: Action[]): Grant[] {
  const grants: Grant[] = [];
  for (const a of actions) {
    switch (a.kind) {
      case "token_approve":
        grants.push({ token: a.token, spender: a.spender, amount: a.amount, unlimited: a.unlimited });
        break;
      case "approval_for_all":
        if (a.approved)
          grants.push({ token: a.token, spender: a.operator, amount: 1n, unlimited: true, forAll: true });
        break;
      case "permit2_approve":
        grants.push({
          token: a.token,
          spender: a.spender,
          amount: a.amount,
          unlimited: a.unlimited,
          until: a.expiration,
        });
        break;
      case "erc2612_permit":
        grants.push({
          token: a.token,
          spender: a.spender,
          amount: a.amount,
          unlimited: a.unlimited,
          until: a.deadline,
        });
        break;
      case "permit2_allowance":
        for (const d of a.details) {
          grants.push({
            token: d.token,
            spender: a.spender,
            amount: d.amount,
            unlimited: d.unlimited,
            until: d.expiration,
          });
        }
        break;
      case "permit2_transfer":
        for (const p of a.permitted)
          grants.push({
            token: p.token,
            spender: a.spender,
            amount: p.amount,
            unlimited: isUnlimited(p.amount),
            until: a.deadline,
          });
        break;
      // These move something once, or are judged by their own checks. A new kind has to be put somewhere.
      case "native_transfer":
      case "token_transfer":
      case "token_transfer_from":
      case "eip3009_transfer":
      case "seaport_order":
      case "eip7702_delegation":
      case "contract_call":
        break;
    }
  }
  return grants;
}

/**
 * Adds what the simulation saw to what the calldata says. The wider of the two counts: a contract
 * can look like it takes a small approval and set a bigger one.
 */
function mergeSimulated(grants: Grant[], approvals: ApprovalChange[]): void {
  for (const a of approvals) {
    const seen = {
      amount: a.amount,
      unlimited: a.forAll || (a.tokenId === undefined && isUnlimited(a.amount)),
      forAll: a.forAll,
    };
    const named = grants.find((g) => g.token === a.token && g.spender === a.spender);
    if (!named) {
      grants.push({ token: a.token, spender: a.spender, ...seen });
    } else if (a.tokenId !== undefined) {
      // approve(address,uint256) reads the same for a coin and an NFT; only the log tells them apart.
      named.amount = a.amount;
      named.unlimited = false;
    } else {
      if (seen.amount > named.amount) named.amount = seen.amount;
      named.unlimited ||= seen.unlimited;
      named.forAll ||= seen.forAll;
    }
  }
}

async function checkGrants(ctx: Context, grants: Grant[]): Promise<void> {
  const active = grants.filter((g) => g.amount > 0n);
  if (active.length === 0) return;
  const infos = await ctx.classify(active.map((g) => g.spender));
  const now = ctx.now();
  for (const g of active) {
    const info = infos.get(getAddress(g.spender));
    const ev = { token: g.token, spender: g.spender };
    if (info?.kind === "eoa") {
      ctx.out.add({
        code: "APPROVAL_TO_EOA",
        severity: "block",
        message: `This gives ${g.spender}, a personal wallet rather than an app contract, the right to move your tokens. Drainers use exactly this.`,
        evidence: ev,
      });
    } else if (info?.kind === "delegated") {
      ctx.out.add({
        code: "APPROVAL_TO_DELEGATED_EOA",
        severity: "warn",
        message: `This gives ${g.spender}, a wallet running delegated code (EIP-7702), the right to move your tokens.`,
        evidence: ev,
      });
    } else {
      ctx.out.add({
        code: g.forAll ? "APPROVAL_FOR_ALL" : "APPROVAL_NEEDS_CONFIRMATION",
        severity: "warn",
        message: g.forAll
          ? `This lets ${g.spender} move every token of collection ${g.token} you own, now and later.`
          : `This lets ${g.spender} spend your tokens without asking again. Only approve apps you trust.`,
        evidence: ev,
      });
    }
    if (g.unlimited && !g.forAll) {
      ctx.out.add({
        code: "UNLIMITED_APPROVAL",
        severity: "warn",
        message: `The allowance for ${g.spender} is unlimited: it can take your whole balance of ${g.token}.`,
        evidence: ev,
      });
    }
    if (g.until !== undefined && g.until > now + LONG_LIVED_SECONDS) {
      ctx.out.add({
        code: "LONG_LIVED_PERMIT",
        severity: "warn",
        message: `This permission stays valid for more than 30 days.`,
        evidence: { ...ev, until: g.until.toString() },
      });
    }
  }
  await ctx.threats(active.map((g) => g.spender));
}

async function checkDelegations(
  ctx: Context,
  list: NonNullable<TxInput["authorizationList"]>,
): Promise<void> {
  for (const auth of list) {
    const delegate = getAddress(auth.address);
    if (auth.chainId === 0n) {
      ctx.out.add({
        code: "EIP7702_ANY_CHAIN",
        severity: "block",
        message: "This EIP-7702 authorization is valid on every chain, not just this one.",
        evidence: { delegate },
      });
    }
    const allowed = ctx.isAllowedDelegate(delegate);
    ctx.out.add({
      code: "EIP7702_DELEGATION",
      severity: allowed ? "warn" : "block",
      message: allowed
        ? `This hands control of your account to ${delegate}, a known smart-account contract.`
        : `This hands full control of your account to ${delegate}, a contract Noderune does not recognize. Phishing kits use this to drain every asset at once.`,
      evidence: { delegate },
    });
  }
  await ctx.threats(list.map((a) => a.address));
}

async function addMultipliers(chain: SecurityChain, sim: SimulationResult): Promise<void> {
  if (!chain.uiMultiplier) return;
  const tokens = sim.changes
    .filter((c) => c.asset.startsWith("erc20:") && c.token)
    .slice(0, MAX_MULTIPLIER_READS);
  await Promise.all(
    tokens.map(async (c) => {
      try {
        const m = await chain.uiMultiplier!(c.token!);
        if (m !== null) c.uiMultiplier = m;
      } catch {
        // Display detail only: the verdict does not depend on it.
      }
    }),
  );
}

/** Identifies everything that is signed, so a check cannot be reused for a transaction that does more. */
function txFingerprint(chainId: number, tx: TxInput): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
        {
          type: "tuple[]",
          components: [
            { name: "chainId", type: "uint256" },
            { name: "address", type: "address" },
            { name: "nonce", type: "uint256" },
          ],
        },
      ],
      [
        BigInt(chainId),
        tx.from,
        tx.to ?? "0x0000000000000000000000000000000000000000",
        tx.value ?? 0n,
        keccak256(tx.data ?? "0x"),
        tx.authorizationList ?? [],
      ],
    ),
  );
}

/** Check a transaction before it is signed. */
export async function checkTransaction(
  deps: EngineDeps,
  tx: TxInput,
  opts: CheckOptions = {},
): Promise<CheckResult> {
  const out = new Collector();
  const ctx = new Context(deps, opts, out);
  const from = getAddress(tx.from);
  const delegations = tx.authorizationList ?? [];
  const actions: Action[] = [
    ...decodeCall(tx.to, tx.value ?? 0n, tx.data),
    ...delegations.map((d) => ({
      kind: "eip7702_delegation" as const,
      chainId: d.chainId,
      delegate: getAddress(d.address),
      nonce: d.nonce,
    })),
  ];

  // Outgoing transfers named in the calldata.
  const recipients: Address[] = [];
  for (const a of actions) {
    if (a.kind === "native_transfer") recipients.push(a.to);
    if (a.kind === "token_transfer") recipients.push(a.to);
    if (a.kind === "token_transfer_from" && a.from === from) recipients.push(a.to);
    if ((a.kind === "token_transfer" || a.kind === "token_transfer_from") && a.to === a.token) {
      out.add({
        code: "SEND_TO_TOKEN_CONTRACT",
        severity: "warn",
        message: `This sends tokens to the token contract ${a.token} itself. They are usually lost for good.`,
        evidence: { token: a.token },
      });
    }
  }

  let simulation: SimulationResult | undefined;
  const [sim] = await Promise.allSettled([
    deps.chain.simulate({
      from,
      ...(tx.to ? { to: getAddress(tx.to) } : {}),
      ...(tx.value ? { value: tx.value } : {}),
      ...(tx.data ? { data: tx.data } : {}),
    }),
    tx.to ? ctx.classify([from, tx.to]) : ctx.classify([from]),
  ]);
  if (sim.status === "rejected") {
    out.unavailable("simulation");
  } else {
    simulation = sim.value;
    await addMultipliers(deps.chain, simulation);
    if (!simulation.ok) {
      out.add({
        code: "SIMULATION_REVERTED",
        severity: "warn",
        message: `This transaction fails in simulation (${simulation.error ?? "reverted"}). It would cost gas and do nothing, or the app is not what it seems.`,
      });
    }
    recipients.push(...simulation.recipients);
    // An outflow is explained only by a decoded transfer of that same asset; anything else
    // left the wallet through code the user cannot read.
    const explains = (c: AssetChange) =>
      actions.some((a) =>
        c.asset === "native"
          ? a.kind === "native_transfer"
          : (a.kind === "token_transfer" || a.kind === "token_transfer_from") && a.token === c.token,
      );
    const hiddenOutflow = simulation.changes.some((c) => c.delta < 0n && !explains(c));
    const inflow = simulation.changes.some((c) => c.delta > 0n);
    if (simulation.ok && hiddenOutflow && !inflow) {
      out.add({
        code: "ASSETS_LEAVE_WITHOUT_RETURN",
        severity: "warn",
        message: "Assets leave your wallet and nothing comes back.",
        evidence: { recipients: simulation.recipients.join(",") },
      });
    }
  }

  const fromInfo = (await ctx.classify([from])).get(from);
  if (fromInfo?.kind === "delegated" && fromInfo.delegate && !ctx.isAllowedDelegate(fromInfo.delegate)) {
    out.add({
      code: "ACCOUNT_DELEGATED",
      severity: "warn",
      message: `Your account already runs code from ${fromInfo.delegate} (EIP-7702). If you did not set this up, move your assets now.`,
      evidence: { delegate: fromInfo.delegate },
    });
  }

  const grants = grantsOf(actions);
  mergeSimulated(grants, simulation?.approvals ?? []);
  await checkGrants(ctx, grants);
  if (delegations.length > 0) await checkDelegations(ctx, delegations);

  const uniqueRecipients = [...new Set(recipients.map((r) => getAddress(r)))];
  ctx.lookalikes(uniqueRecipients, from);
  await ctx.threats([
    ...uniqueRecipients,
    ...(tx.to ? [tx.to] : []),
    ...(fromInfo?.delegate ? [fromInfo.delegate] : []),
  ]);

  return {
    verdict: verdictOf(out.findings),
    findings: out.findings,
    actions,
    ...(simulation ? { simulation } : {}),
    fingerprint: txFingerprint(deps.chain.chainId, tx),
  };
}

/** Check an eth_signTypedData_v4 request before it is signed. Throws TypedDataError when malformed. */
export async function checkTypedData(
  deps: EngineDeps,
  req: { signer: Address; typedData: TypedDataInput },
  opts: CheckOptions = {},
): Promise<CheckResult> {
  const out = new Collector();
  const ctx = new Context(deps, opts, out);
  const signer = getAddress(req.signer);
  const decoded = decodeTypedData(req.typedData);

  if (decoded.chainId === null) {
    out.add({
      code: "MISSING_CHAIN_ID",
      severity: "warn",
      message: "This signature request does not name a chain, so it may be replayed elsewhere.",
    });
  } else if (decoded.chainId !== BigInt(deps.chain.chainId)) {
    out.add({
      code: "WRONG_CHAIN",
      severity: "block",
      message: `This signature is for chain ${decoded.chainId}, not Robinhood Chain (${deps.chain.chainId}). Sites ask for this to drain assets on another chain.`,
      evidence: { chainId: decoded.chainId.toString() },
    });
  }
  if (!decoded.recognized) {
    out.add({
      code: "UNKNOWN_TYPED_DATA",
      severity: "warn",
      message: `Noderune does not recognize this "${req.typedData.primaryType}" signature, so it cannot say what it allows. Only sign it for an app you trust.`,
      evidence: { primaryType: req.typedData.primaryType.slice(0, 64) },
    });
  }

  for (const a of decoded.actions) {
    if (a.kind === "erc2612_permit" && a.owner !== signer) {
      out.add({
        code: "PERMIT_SIGNER_MISMATCH",
        severity: "warn",
        message: `This permit is for ${a.owner}, not the wallet signing it.`,
        evidence: { owner: a.owner },
      });
    }
    if (a.kind === "eip3009_transfer") {
      if (a.from !== signer) {
        out.add({
          code: "PERMIT_SIGNER_MISMATCH",
          severity: "warn",
          message: `This authorization moves tokens from ${a.from}, not the wallet signing it.`,
          evidence: { owner: a.from },
        });
      }
      out.add({
        code: "TRANSFER_AUTHORIZATION",
        severity: "warn",
        message: `Signing this sends ${a.value} units of ${a.token} to ${a.to}. Anyone holding the signature can submit it.`,
        evidence: { token: a.token, to: a.to, value: a.value.toString() },
      });
      ctx.lookalikes([a.to], signer);
      await ctx.threats([a.to]);
    }
    if (a.kind === "seaport_order" && a.offerItems > 0 && a.considerationToOfferer === 0) {
      out.add({
        code: "FREE_LISTING",
        severity: "block",
        message: "This listing gives your items away: nothing in the order pays you.",
        evidence: { offerer: a.offerer },
      });
    }
  }
  await checkGrants(ctx, grantsOf(decoded.actions));
  if (decoded.verifyingContract) await ctx.threats([decoded.verifyingContract]);

  return {
    verdict: verdictOf(out.findings),
    findings: out.findings,
    actions: decoded.actions,
    fingerprint: decoded.digest,
  };
}

/** Check an address someone is about to send to, approve, or trust. */
export async function checkAddress(
  deps: EngineDeps,
  req: { address: Address },
  opts: CheckOptions = {},
): Promise<CheckResult & { info?: AddressInfo }> {
  const out = new Collector();
  const ctx = new Context(deps, opts, out);
  const address = getAddress(req.address);
  const info = (await ctx.classify([address])).get(address);
  if (info?.kind === "delegated" && info.delegate && !ctx.isAllowedDelegate(info.delegate)) {
    out.add({
      code: "ACCOUNT_DELEGATED",
      severity: "warn",
      message: `This wallet runs code from ${info.delegate} (EIP-7702).`,
      evidence: { delegate: info.delegate },
    });
  }
  ctx.lookalikes([address], undefined);
  await ctx.threats([address, ...(info?.delegate ? [info.delegate] : [])]);
  return { verdict: verdictOf(out.findings), findings: out.findings, actions: [], ...(info ? { info } : {}) };
}
