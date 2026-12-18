import {
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  isAddressEqual,
  parseSignature,
  recoverTypedDataAddress,
  size,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { eip3009Abi, TRANSFER_WITH_AUTHORIZATION_TYPES } from "./abi.js";
import { USDG_DOMAIN } from "./addresses.js";

/** An EIP-3009 TransferWithAuthorization signed by the payer. */
export interface UsdgAuthorization {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
  /** 65-byte ECDSA signature. Smart-contract wallets pay with a plain transfer instead. */
  signature: Hex;
}

export type AuthorizationErrorCode =
  | "WRONG_RECIPIENT"
  | "VALUE_TOO_LOW"
  | "VALUE_TOO_HIGH"
  | "NOT_YET_VALID"
  | "EXPIRES_TOO_SOON"
  | "EXPIRES_TOO_LATE"
  | "BAD_NONCE"
  | "BAD_SIGNATURE"
  | "SIGNER_MISMATCH"
  | "ALREADY_USED"
  | "WOULD_REVERT";

export class AuthorizationError extends Error {
  constructor(
    readonly code: AuthorizationErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface AuthorizationPolicy {
  chainId: number;
  usdg: Address;
  receiver: Address;
  minValue: bigint;
  maxValue: bigint;
  /** Unix seconds. */
  now: bigint;
  /** The settler needs this much time left to submit. */
  minRemainingSeconds: bigint;
  /** Long-lived authorizations are refused: they sit around as bearer instruments. */
  maxRemainingSeconds: bigint;
}

export function usdgTypedData(chainId: number, usdg: Address, a: UsdgAuthorization) {
  return {
    domain: { ...USDG_DOMAIN, chainId, verifyingContract: usdg },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization" as const,
    message: {
      from: a.from,
      to: a.to,
      value: a.value,
      validAfter: a.validAfter,
      validBefore: a.validBefore,
      nonce: a.nonce,
    },
  };
}

/** Split a 65-byte signature into the v, r, s arguments USDG expects. */
export function splitSignature(signature: Hex): { v: number; r: Hex; s: Hex } {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new AuthorizationError("BAD_SIGNATURE", "Signature must be 65 bytes");
  }
  const sig = parseSignature(signature);
  const v = sig.v !== undefined ? Number(sig.v) : sig.yParity + 27;
  if (v !== 27 && v !== 28) throw new AuthorizationError("BAD_SIGNATURE", "Signature v must be 27 or 28");
  return { v, r: sig.r, s: sig.s };
}

/**
 * Checks that need no RPC: recipient, amount, time window, nonce shape and the
 * signer. Run before anything is stored, so junk never reaches the queue.
 */
export async function checkAuthorizationOffchain(
  a: UsdgAuthorization,
  p: AuthorizationPolicy,
): Promise<void> {
  if (!isAddressEqual(a.to, p.receiver))
    throw new AuthorizationError("WRONG_RECIPIENT", "Authorization must pay the Noderune receiver");
  if (a.value < p.minValue)
    throw new AuthorizationError("VALUE_TOO_LOW", "Amount is below the minimum top-up");
  if (a.value > p.maxValue)
    throw new AuthorizationError("VALUE_TOO_HIGH", "Amount is above the maximum top-up");
  if (a.validAfter > p.now) throw new AuthorizationError("NOT_YET_VALID", "Authorization is not valid yet");
  if (a.validBefore < p.now + p.minRemainingSeconds)
    throw new AuthorizationError("EXPIRES_TOO_SOON", "Authorization expires too soon");
  if (a.validBefore > p.now + p.maxRemainingSeconds)
    throw new AuthorizationError("EXPIRES_TOO_LATE", "Authorization is valid for too long");
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce) || size(a.nonce) !== 32)
    throw new AuthorizationError("BAD_NONCE", "Nonce must be 32 bytes");

  splitSignature(a.signature);
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({
      ...usdgTypedData(p.chainId, p.usdg, a),
      signature: a.signature,
    });
  } catch {
    throw new AuthorizationError("BAD_SIGNATURE", "Signature could not be recovered");
  }
  if (!isAddressEqual(signer, a.from))
    throw new AuthorizationError("SIGNER_MISMATCH", "Signature was not made by the payer");
}

export async function isAuthorizationUsed(
  client: PublicClient,
  usdg: Address,
  from: Address,
  nonce: Hex,
): Promise<boolean> {
  return client.readContract({
    address: usdg,
    abi: eip3009Abi,
    functionName: "authorizationState",
    args: [getAddress(from), nonce],
  });
}

export function transferWithAuthorizationArgs(a: UsdgAuthorization) {
  const { v, r, s } = splitSignature(a.signature);
  return [
    getAddress(a.from),
    getAddress(a.to),
    a.value,
    a.validAfter,
    a.validBefore,
    a.nonce,
    v,
    r,
    s,
  ] as const;
}

/**
 * Dry-run the transfer on the current chain state. Catches a spent balance, a frozen account, or a
 * signature the token rejects. A nonce that was used before is not caught: USDG accepts it and moves
 * nothing, so ask `isAuthorizationUsed` as well.
 * Returns the revert reason, or null if it would succeed. RPC failures throw.
 */
export async function simulateAuthorization(
  client: PublicClient,
  usdg: Address,
  a: UsdgAuthorization,
  caller: Address,
): Promise<string | null> {
  try {
    await client.simulateContract({
      address: usdg,
      abi: eip3009Abi,
      functionName: "transferWithAuthorization",
      args: transferWithAuthorizationArgs(a),
      account: caller,
    });
    return null;
  } catch (err) {
    if (err instanceof BaseError) {
      const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
      if (revert instanceof ContractFunctionRevertedError) {
        return revert.reason ?? revert.shortMessage ?? "reverted";
      }
    }
    throw err;
  }
}
