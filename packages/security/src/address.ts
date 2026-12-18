import { getAddress, type Address, type Hex } from "viem";
import type { AddressInfo } from "./types.js";

const DELEGATION_PREFIX = "0xef0100";

/** Classify an address from its code: plain EOA, EIP-7702 delegated EOA, or contract. */
export function classifyCode(address: Address, code: Hex | undefined): AddressInfo {
  const a = getAddress(address);
  if (!code || code === "0x") return { address: a, kind: "eoa" };
  const lower = code.toLowerCase();
  if (lower.length === 2 + 23 * 2 && lower.startsWith(DELEGATION_PREFIX)) {
    return { address: a, kind: "delegated", delegate: getAddress(`0x${lower.slice(8)}`) };
  }
  return { address: a, kind: "contract" };
}

/** Characters compared at each end. Poisoning tools brute-force 4-6 matching hex characters. */
const PREFIX = 4;
const SUFFIX = 4;

/**
 * Find a known address that `candidate` imitates: same first and last characters, different
 * address. Wallets show shortened addresses (0x1234…abcd), which is exactly what this copies.
 */
export function findLookalike(candidate: Address, known: readonly Address[]): Address | null {
  const c = candidate.toLowerCase();
  for (const k of known) {
    const l = k.toLowerCase();
    if (l === c) continue;
    if (c.slice(2, 2 + PREFIX) === l.slice(2, 2 + PREFIX) && c.slice(-SUFFIX) === l.slice(-SUFFIX))
      return getAddress(k);
  }
  return null;
}
