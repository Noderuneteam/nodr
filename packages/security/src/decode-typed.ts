import { getAddress, hashTypedData, isAddress, type Address, type Hex, type TypedDataDefinition } from "viem";
import { isUnlimited, PERMIT2 } from "./decode-call.js";
import type { Action } from "./types.js";

export interface TypedDataInput {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface DecodedTypedData {
  actions: Action[];
  /** domain.chainId, or null when the domain has none. */
  chainId: bigint | null;
  verifyingContract: Address | null;
  /** The EIP-712 digest a wallet would sign. */
  digest: Hex;
  recognized: boolean;
}

export class TypedDataError extends Error {}

const MAX_ITEMS = 64;

const big = (v: unknown, field: string): bigint => {
  if (typeof v === "bigint") return v;
  if (
    (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ||
    (typeof v === "string" && /^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(v))
  ) {
    return BigInt(v);
  }
  throw new TypedDataError(`${field} is not an unsigned integer`);
};

const addr = (v: unknown, field: string): Address => {
  if (typeof v !== "string" || !isAddress(v, { strict: false }))
    throw new TypedDataError(`${field} is not an address`);
  return getAddress(v);
};

const obj = (v: unknown, field: string): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new TypedDataError(`${field} is not an object`);
  return v as Record<string, unknown>;
};

const list = (v: unknown, field: string): Record<string, unknown>[] => {
  if (!Array.isArray(v)) throw new TypedDataError(`${field} is not a list`);
  if (v.length > MAX_ITEMS) throw new TypedDataError(`${field} has too many items`);
  return v.map((x, i) => obj(x, `${field}[${i}]`));
};

/**
 * Decode an eth_signTypedData_v4 payload into the actions it authorizes. Throws TypedDataError
 * if the payload is malformed (a wallet would refuse it too); unknown but well-formed payloads
 * come back with `recognized: false`.
 */
export function decodeTypedData(input: TypedDataInput): DecodedTypedData {
  let digest: Hex;
  try {
    digest = hashTypedData(input as unknown as TypedDataDefinition);
  } catch (err) {
    throw new TypedDataError(`malformed typed data: ${(err as Error).message.split("\n")[0]}`);
  }

  const domain = input.domain;
  const chainId = domain.chainId === undefined ? null : big(domain.chainId, "domain.chainId");
  const verifyingContract =
    domain.verifyingContract === undefined
      ? null
      : addr(domain.verifyingContract, "domain.verifyingContract");
  const m = input.message;
  const actions: Action[] = [];
  const base = { chainId, verifyingContract, digest };

  const fields = new Set((input.types[input.primaryType] ?? []).map((f) => f.name));
  const has = (...names: string[]) => names.every((n) => fields.has(n));

  // Shapes are matched by their fields, not only by name: a contract that accepts a renamed
  // copy of a permit grants the same power. Only the canonical name on the canonical contract
  // counts as "recognized"; renamed copies still get the grant checks plus a warning.
  const permit2Names = new Set([
    "PermitSingle",
    "PermitBatch",
    "PermitTransferFrom",
    "PermitBatchTransferFrom",
    "PermitWitnessTransferFrom",
    "PermitBatchWitnessTransferFrom",
  ]);
  const canonicalPermit2 = verifyingContract === PERMIT2 && permit2Names.has(input.primaryType);
  const canonical =
    canonicalPermit2 ||
    (verifyingContract !== null &&
      ["Permit", "TransferWithAuthorization", "ReceiveWithAuthorization", "OrderComponents"].includes(
        input.primaryType,
      ));
  const shapes = (): DecodedTypedData | null => {
    if (has("details", "spender", "sigDeadline")) {
      const details = Array.isArray(m.details) ? list(m.details, "details") : [obj(m.details, "details")];
      actions.push({
        kind: "permit2_allowance",
        spender: addr(m.spender, "spender"),
        sigDeadline: big(m.sigDeadline, "sigDeadline"),
        details: details.map((d, i) => {
          const amount = big(d.amount, `details[${i}].amount`);
          return {
            token: addr(d.token, `details[${i}].token`),
            amount,
            expiration: big(d.expiration, `details[${i}].expiration`),
            unlimited: isUnlimited(amount),
          };
        }),
      });
      return { ...base, actions, recognized: canonicalPermit2 };
    }
    if (has("permitted", "spender", "deadline")) {
      const permitted = Array.isArray(m.permitted)
        ? list(m.permitted, "permitted")
        : [obj(m.permitted, "permitted")];
      actions.push({
        kind: "permit2_transfer",
        spender: addr(m.spender, "spender"),
        deadline: big(m.deadline, "deadline"),
        permitted: permitted.map((p, i) => ({
          token: addr(p.token, `permitted[${i}].token`),
          amount: big(p.amount, `permitted[${i}].amount`),
        })),
      });
      return { ...base, actions, recognized: canonicalPermit2 };
    }

    if (verifyingContract) {
      const canonicalPermit = input.primaryType === "Permit";
      if (has("owner", "spender", "value", "deadline")) {
        const amount = big(m.value, "value");
        actions.push({
          kind: "erc2612_permit",
          token: verifyingContract,
          owner: addr(m.owner, "owner"),
          spender: addr(m.spender, "spender"),
          amount,
          deadline: big(m.deadline, "deadline"),
          unlimited: isUnlimited(amount),
        });
        return { ...base, actions, recognized: canonicalPermit };
      }
      // DAI-style permit: allowed=true grants an unlimited allowance.
      if (has("holder", "spender", "expiry", "allowed")) {
        const allowed = m.allowed === true || m.allowed === "true";
        actions.push({
          kind: "erc2612_permit",
          token: verifyingContract,
          owner: addr(m.holder, "holder"),
          spender: addr(m.spender, "spender"),
          amount: allowed ? 2n ** 256n - 1n : 0n,
          deadline: big(m.expiry, "expiry"),
          unlimited: allowed,
        });
        return { ...base, actions, recognized: canonicalPermit };
      }
    }

    if (
      (input.primaryType === "TransferWithAuthorization" ||
        input.primaryType === "ReceiveWithAuthorization") &&
      verifyingContract &&
      has("from", "to", "value", "validAfter", "validBefore", "nonce")
    ) {
      actions.push({
        kind: "eip3009_transfer",
        token: verifyingContract,
        from: addr(m.from, "from"),
        to: addr(m.to, "to"),
        value: big(m.value, "value"),
        validBefore: big(m.validBefore, "validBefore"),
        receive: input.primaryType === "ReceiveWithAuthorization",
      });
      return { ...base, actions, recognized: true };
    }

    if (input.primaryType === "OrderComponents" && has("offerer", "offer", "consideration")) {
      const offerer = addr(m.offerer, "offerer");
      const offer = list(m.offer, "offer");
      const consideration = list(m.consideration, "consideration");
      const toOfferer = consideration.filter((c, i) => {
        const recipient = addr(c.recipient, `consideration[${i}].recipient`);
        return (
          recipient === offerer &&
          (big(c.startAmount, `consideration[${i}].startAmount`) > 0n ||
            big(c.endAmount, `consideration[${i}].endAmount`) > 0n)
        );
      }).length;
      actions.push({
        kind: "seaport_order",
        offerer,
        offerItems: offer.length,
        considerationToOfferer: toOfferer,
      });
      return { ...base, actions, recognized: true };
    }

    return null;
  };
  try {
    const matched = shapes();
    if (matched) return matched;
  } catch (err) {
    // A malformed canonical payload is an error; a look-alike that fails to parse is just unknown.
    if (canonical) throw err;
    actions.length = 0;
  }
  return { ...base, actions, recognized: false };
}
