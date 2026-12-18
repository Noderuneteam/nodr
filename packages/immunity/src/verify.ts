import { getAddress, type Address, type Hex } from "viem";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_LOGS = 2_000;
const MAX_CANDIDATES = 8;

export interface TxFacts {
  hash: Hex;
  from: Address;
  to: Address | null;
  value: bigint;
  /** "success" or "reverted". */
  status: "success" | "reverted";
  logs: { address: Address; topics: Hex[]; data: Hex }[];
}

/** Chain reads the verifier needs. `null` means the transaction does not exist (yet). */
export interface VerifierChain {
  getTx(hash: Hex): Promise<TxFacts | null>;
}

export type CandidateRole = "caller" | "called_contract" | "recipient";

export interface Candidate {
  address: Address;
  role: CandidateRole;
}

export interface TxVerdict {
  /**
   * strong: someone other than the reporter moved the reporter's assets (approval or permit
   * abuse) and nothing came back to the reporter. weak: the reporter sent the transaction or got
   * something back, which looks the same as a payment or a trade. none: nothing left the
   * reporter. not_found / reverted: nothing to judge.
   */
  outcome: "strong" | "weak" | "none" | "not_found" | "reverted";
  candidates: Candidate[];
  /** Outgoing transfers that back the outcome, for the published evidence. */
  outflows: { asset: Address | "native"; to: Address; amount: string }[];
}

const topicAddress = (t: Hex | undefined): Address | null =>
  t && t.length === 66 ? getAddress(`0x${t.slice(26)}`) : null;

/**
 * Deterministic first pass over a reported transaction. It only reads facts from the receipt;
 * it never lists anything by itself. Protected addresses (shared infrastructure, the reporter)
 * are never candidates, so a report cannot get a token, router or Permit2 listed.
 */
export async function verifyTxReport(
  chain: VerifierChain,
  r: { txHash: Hex; reporter: Address; protectedAddresses: Address[] },
): Promise<TxVerdict> {
  const tx = await chain.getTx(r.txHash);
  if (!tx) return { outcome: "not_found", candidates: [], outflows: [] };
  if (tx.status !== "success") return { outcome: "reverted", candidates: [], outflows: [] };

  const reporter = getAddress(r.reporter);
  const guarded = new Set([reporter, ZERO, ...r.protectedAddresses.map((a) => getAddress(a))]);
  const outflows: TxVerdict["outflows"] = [];

  if (getAddress(tx.from) === reporter && tx.value > 0n && tx.to) {
    outflows.push({ asset: "native", to: getAddress(tx.to), amount: tx.value.toString() });
  }
  // Anything coming back to the reporter in the same transaction (a swap, a fill, a refund)
  // means a trade, not a theft: never "strong". A transfer of zero is not anything.
  let inflow = false;
  for (const log of tx.logs.slice(0, MAX_LOGS)) {
    if (log.topics[0] !== TRANSFER) continue;
    const from = topicAddress(log.topics[1]);
    const to = topicAddress(log.topics[2]);
    const amount = log.topics.length === 4 ? 1n : log.data.length >= 66 ? BigInt(log.data.slice(0, 66)) : 0n;
    if (from === to || amount === 0n) continue;
    if (to === reporter) inflow = true;
    else if (from === reporter && to)
      outflows.push({ asset: getAddress(log.address), to, amount: amount.toString() });
  }
  if (outflows.length === 0) return { outcome: "none", candidates: [], outflows };

  const candidates: Candidate[] = [];
  const add = (address: Address | null, role: CandidateRole) => {
    if (!address) return;
    const a = getAddress(address);
    if (guarded.has(a) || candidates.some((c) => c.address === a)) return;
    candidates.push({ address: a, role });
  };
  const reporterSent = getAddress(tx.from) === reporter;
  if (!reporterSent) add(tx.from, "caller");
  if (tx.to) add(tx.to, "called_contract");
  for (const o of outflows) add(o.to, "recipient");

  return {
    outcome: reporterSent || inflow ? "weak" : "strong",
    candidates: candidates.slice(0, MAX_CANDIDATES),
    outflows: outflows.slice(0, 32),
  };
}
