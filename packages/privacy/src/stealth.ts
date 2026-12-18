import { secp256k1 } from "@noble/curves/secp256k1";
import {
  bytesToHex,
  concatHex,
  encodeFunctionData,
  getAddress,
  hexToBytes,
  isAddress,
  isHex,
  keccak256,
  numberToHex,
  parseAbi,
  size,
  sliceHex,
  type Address,
  type Hex,
} from "viem";
import { publicKeyToAddress } from "viem/accounts";

/**
 * ERC-5564 stealth addresses, scheme 1 (secp256k1 with view tags), and the ERC-6538 registry.
 *
 * Same math as the reference SDK (ScopeLift stealth-address-sdk), so announcements made
 * here can be found by any ERC-5564 wallet and the other way around:
 *   shared = ECDH(ephemeralPriv, viewingPub)  (33-byte compressed point)
 *   h      = keccak256(shared); viewTag = h[0]
 *   stealthPub = spendingPub + h*G;  stealthPriv = spendingPriv + h (mod n)
 *
 * Everything here is pure and runs in the browser. Private keys (spending, viewing,
 * stealth) belong on the user's device: the server only ever sees public announcements.
 */

/** Canonical deterministic deployments; both verified on Robinhood Chain (4663). */
export const ERC5564_ANNOUNCER: Address = "0x55649E01B5Df198D18D95b5cc5051630cfD45564";
export const ERC6538_REGISTRY: Address = "0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538";
export const SCHEME_ID = 1n;

export const announcerAbi = parseAbi([
  "function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)",
  "event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)",
]);
export const registryAbi = parseAbi([
  "function registerKeys(uint256 schemeId, bytes stealthMetaAddress)",
  "function stealthMetaAddressOf(address registrant, uint256 schemeId) view returns (bytes)",
]);

export class StealthError extends Error {}

export interface StealthMetaAddress {
  /** Compressed (33-byte) secp256k1 public keys. */
  spendingPublicKey: Hex;
  viewingPublicKey: Hex;
}

export interface StealthKeys extends StealthMetaAddress {
  spendingPrivateKey: Hex;
  viewingPrivateKey: Hex;
}

const N = secp256k1.CURVE.n;

function compressedPoint(hex: string, what: string): Hex {
  const h = (hex.startsWith("0x") ? hex : `0x${hex}`) as Hex;
  if (!isWholeHex(h) || size(h) !== 33 || !/^0x0[23]/i.test(h))
    throw new StealthError(`${what} must be a compressed public key`);
  try {
    return bytesToHex(secp256k1.ProjectivePoint.fromHex(hexToBytes(h)).toRawBytes(true));
  } catch {
    throw new StealthError(`${what} is not a point on secp256k1`);
  }
}

function scalar(hex: Hex, what: string): bigint {
  if (!isWholeHex(hex) || size(hex) !== 32) throw new StealthError(`${what} must be 32 bytes`);
  const k = BigInt(hex);
  if (k === 0n || k >= N) throw new StealthError(`${what} is out of range`);
  return k;
}

const toHex32 = (k: bigint): Hex => numberToHex(k, { size: 32 });
/** viem `size` rounds odd-length hex up; require whole bytes. */
const isWholeHex = (v: string): v is Hex => isHex(v) && v.length % 2 === 0;
const UINT256_LIMIT = 1n << 256n;

/**
 * Accepts "st:<chain>:0x<spend><view>", or the raw 66-byte (or 33-byte: one key for both)
 * hex as stored in the ERC-6538 registry. Every key is checked to be on the curve.
 */
export function parseMetaAddress(input: string): StealthMetaAddress {
  let raw = input.trim();
  if (raw.startsWith("st:")) {
    const parts = raw.split(":");
    if (parts.length !== 3 || !/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/i.test(parts[1]!))
      throw new StealthError("invalid stealth meta-address URI");
    raw = parts[2]!;
  }
  if (!raw.startsWith("0x")) raw = `0x${raw}`;
  if (!isWholeHex(raw)) throw new StealthError("stealth meta-address must be hex");
  const len = size(raw as Hex);
  if (len !== 33 && len !== 66) throw new StealthError("stealth meta-address must be 33 or 66 bytes");
  const spendingPublicKey = compressedPoint(sliceHex(raw as Hex, 0, 33), "spending key");
  const viewingPublicKey =
    len === 66 ? compressedPoint(sliceHex(raw as Hex, 33, 66), "viewing key") : spendingPublicKey;
  return { spendingPublicKey, viewingPublicKey };
}

/** "st:<prefix>:0x…" (ERC-5564 uses the chain's short name; "eth" is the common default). */
export function formatMetaAddress(m: StealthMetaAddress, prefix = "eth"): string {
  const k = normalizeMeta(m);
  return `st:${prefix}:${concatHex([k.spendingPublicKey, k.viewingPublicKey])}`;
}

function normalizeMeta(m: StealthMetaAddress): StealthMetaAddress {
  return {
    spendingPublicKey: compressedPoint(m.spendingPublicKey, "spending key"),
    viewingPublicKey: compressedPoint(m.viewingPublicKey, "viewing key"),
  };
}

function keysFrom(spending: Uint8Array, viewing: Uint8Array): StealthKeys {
  return {
    spendingPrivateKey: bytesToHex(spending),
    viewingPrivateKey: bytesToHex(viewing),
    spendingPublicKey: bytesToHex(secp256k1.getPublicKey(spending, true)),
    viewingPublicKey: bytesToHex(secp256k1.getPublicKey(viewing, true)),
  };
}

/** The full set again from the two private halves, as read from a backup. */
export function stealthKeysFromPrivate(spending: Hex, viewing: Hex): StealthKeys {
  return keysFrom(
    hexToBytes(toHex32(scalar(spending, "spending key"))),
    hexToBytes(toHex32(scalar(viewing, "viewing key"))),
  );
}

/** Fresh random keys. The caller must back them up: losing them loses the funds. */
export function generateStealthKeys(): StealthKeys {
  return keysFrom(secp256k1.utils.randomPrivateKey(), secp256k1.utils.randomPrivateKey());
}

/**
 * Keys derived from a 65-byte wallet signature over a fixed message, as the reference SDK
 * does: spending = keccak(r), viewing = keccak(s). Signing the same message again recovers
 * them. Only for wallets with deterministic signatures (RFC 6979 EOAs); smart-contract and
 * MPC wallets may sign differently each time and must not use this.
 */
export function stealthKeysFromSignature(signature: Hex): StealthKeys {
  if (!isWholeHex(signature) || size(signature) !== 65) throw new StealthError("signature must be 65 bytes");
  // A zeroed or junk "signature" from a broken signer would give keys anyone can compute.
  scalar(sliceHex(signature, 0, 32), "signature r");
  scalar(sliceHex(signature, 32, 64), "signature s");
  if (![0, 1, 27, 28].includes(Number(BigInt(sliceHex(signature, 64, 65)))))
    throw new StealthError("signature v is invalid");
  const spending = hexToBytes(keccak256(sliceHex(signature, 0, 32)));
  const viewing = hexToBytes(keccak256(sliceHex(signature, 32, 64)));
  scalar(bytesToHex(spending), "derived spending key");
  scalar(bytesToHex(viewing), "derived viewing key");
  return keysFrom(spending, viewing);
}

function hashedSecret(priv: Uint8Array, pub: Hex): Hex {
  const h = keccak256(secp256k1.getSharedSecret(priv, hexToBytes(pub), true));
  scalar(h, "hashed shared secret");
  return h;
}

function stealthAddressOf(spendingPublicKey: Hex, h: Hex): Address {
  const point = secp256k1.ProjectivePoint.fromHex(hexToBytes(spendingPublicKey)).add(
    secp256k1.ProjectivePoint.BASE.multiply(BigInt(h)),
  );
  if (point.equals(secp256k1.ProjectivePoint.ZERO)) throw new StealthError("degenerate stealth point");
  return getAddress(publicKeyToAddress(bytesToHex(point.toRawBytes(false))));
}

export interface GeneratedStealthAddress {
  stealthAddress: Address;
  /** Compressed, 33 bytes: goes into the Announcement. */
  ephemeralPublicKey: Hex;
  viewTag: number;
}

/**
 * Sender side: a one-time address only the meta-address owner can spend from. Pass
 * `ephemeralPrivateKey` only in tests; reusing one links payments together.
 */
export function generateStealthAddress(
  meta: StealthMetaAddress | string,
  ephemeralPrivateKey?: Hex,
): GeneratedStealthAddress {
  const m = typeof meta === "string" ? parseMetaAddress(meta) : normalizeMeta(meta);
  const eph =
    ephemeralPrivateKey !== undefined
      ? hexToBytes(toHex32(scalar(ephemeralPrivateKey, "ephemeral key")))
      : secp256k1.utils.randomPrivateKey();
  const h = hashedSecret(eph, m.viewingPublicKey);
  return {
    stealthAddress: stealthAddressOf(m.spendingPublicKey, h),
    ephemeralPublicKey: bytesToHex(secp256k1.getPublicKey(eph, true)),
    viewTag: Number(BigInt(sliceHex(h, 0, 1))),
  };
}

export interface AnnouncementLike {
  stealthAddress: Address;
  ephemeralPublicKey: Hex;
  /** First byte of the metadata. */
  viewTag: number;
}

/**
 * Recipient side, with the viewing private key and spending public key only (a "view-only"
 * scanner cannot spend). The view tag rejects ~255/256 of foreign announcements cheaply.
 */
export function isMyAnnouncement(
  a: AnnouncementLike,
  keys: { viewingPrivateKey: Hex; spendingPublicKey: Hex },
): boolean {
  // Bad keys are the caller's bug: fail on the first announcement, not after a partial scan.
  const viewing = hexToBytes(toHex32(scalar(keys.viewingPrivateKey, "viewing key")));
  const spendingPublicKey = compressedPoint(keys.spendingPublicKey, "spending key");
  // Anyone can announce garbage; it is simply not ours.
  if (!isAddress(a.stealthAddress, { strict: false })) return false;
  let eph: Hex;
  try {
    eph = compressedPoint(a.ephemeralPublicKey, "ephemeral key");
  } catch {
    return false;
  }
  const h = keccak256(secp256k1.getSharedSecret(viewing, hexToBytes(eph), true));
  if (Number(BigInt(sliceHex(h, 0, 1))) !== a.viewTag) return false;
  if (BigInt(h) === 0n || BigInt(h) >= N) return false;
  try {
    return stealthAddressOf(spendingPublicKey, h) === getAddress(a.stealthAddress);
  } catch {
    return false;
  }
}

/** Private key of a stealth address that `isMyAnnouncement` matched. Checked against the address. */
export function computeStealthPrivateKey(
  a: AnnouncementLike,
  keys: { viewingPrivateKey: Hex; spendingPrivateKey: Hex },
): Hex {
  const h = hashedSecret(
    hexToBytes(toHex32(scalar(keys.viewingPrivateKey, "viewing key"))),
    compressedPoint(a.ephemeralPublicKey, "ephemeral key"),
  );
  const k = (scalar(keys.spendingPrivateKey, "spending key") + BigInt(h)) % N;
  if (k === 0n) throw new StealthError("degenerate stealth key");
  const key = toHex32(k);
  const addr = getAddress(publicKeyToAddress(bytesToHex(secp256k1.getPublicKey(hexToBytes(key), false))));
  if (addr !== getAddress(a.stealthAddress)) throw new StealthError("announcement is not for these keys");
  return key;
}

/**
 * ERC-5564 metadata: view tag, then what was sent (selector, token, amount), 57 bytes.
 * Parsed metadata is what the announcer CLAIMS: anyone can announce "100 ETH" to any stealth
 * address without sending anything. Show balances from the chain, never from metadata.
 */
export type DeliveredAsset =
  { kind: "native"; amount: bigint } | { kind: "erc20"; token: Address; amount: bigint };

const NATIVE_MARK = "0xeeeeeeee" as const;
const NATIVE_TOKEN = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as const;
const TRANSFER_SELECTOR = "0xa9059cbb" as const;
const TRANSFER_FROM_SELECTOR = "0x23b872dd" as const;

export function buildMetadata(viewTag: number, asset?: DeliveredAsset): Hex {
  if (!Number.isInteger(viewTag) || viewTag < 0 || viewTag > 255)
    throw new StealthError("view tag must be one byte");
  const tag = numberToHex(viewTag, { size: 1 });
  if (!asset) return tag;
  if (asset.amount < 0n || asset.amount >= UINT256_LIMIT)
    throw new StealthError("amount must fit in uint256");
  const out =
    asset.kind === "native"
      ? concatHex([tag, NATIVE_MARK, NATIVE_TOKEN, numberToHex(asset.amount, { size: 32 })])
      : concatHex([tag, TRANSFER_SELECTOR, getAddress(asset.token), numberToHex(asset.amount, { size: 32 })]);
  return out.toLowerCase() as Hex;
}

/** View tag and, when present and well formed, the delivered asset. Never throws on junk. */
export function parseMetadata(metadata: Hex): { viewTag: number; asset: DeliveredAsset | null } | null {
  if (!isWholeHex(metadata) || size(metadata) < 1) return null;
  const viewTag = Number(BigInt(sliceHex(metadata, 0, 1)));
  // One asset only; longer custom or multi-asset metadata is not guessed at.
  if (size(metadata) !== 57) return { viewTag, asset: null };
  const marker = sliceHex(metadata, 1, 5).toLowerCase();
  const token = sliceHex(metadata, 5, 25);
  const amount = BigInt(sliceHex(metadata, 25, 57));
  if (marker === NATIVE_MARK && token.toLowerCase() === NATIVE_TOKEN)
    return { viewTag, asset: { kind: "native", amount } };
  if (marker === TRANSFER_SELECTOR || marker === TRANSFER_FROM_SELECTOR)
    return { viewTag, asset: { kind: "erc20", token: getAddress(token), amount } };
  return { viewTag, asset: null };
}

/** Calldata for Announcer.announce. The sender (or Noderune, for its own payouts) submits it. */
export function announceCalldata(g: GeneratedStealthAddress, asset?: DeliveredAsset): Hex {
  return encodeFunctionData({
    abi: announcerAbi,
    functionName: "announce",
    args: [SCHEME_ID, g.stealthAddress, g.ephemeralPublicKey, buildMetadata(g.viewTag, asset)],
  });
}

/** Calldata for Registry.registerKeys, sent by the user's own wallet. */
export function registerKeysCalldata(m: StealthMetaAddress): Hex {
  return encodeFunctionData({
    abi: registryAbi,
    functionName: "registerKeys",
    args: [
      SCHEME_ID,
      concatHex([
        compressedPoint(m.spendingPublicKey, "spending key"),
        compressedPoint(m.viewingPublicKey, "viewing key"),
      ]),
    ],
  });
}
