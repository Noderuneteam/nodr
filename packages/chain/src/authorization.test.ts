import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import {
  AuthorizationError,
  checkAuthorizationOffchain,
  splitSignature,
  transferWithAuthorizationArgs,
  usdgTypedData,
  type AuthorizationPolicy,
  type UsdgAuthorization,
} from "./authorization.js";

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address;
const RECEIVER = "0x1111111111111111111111111111111111111111" as Address;
const NOW = 1_800_000_000n;
const payer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());

const policy: AuthorizationPolicy = {
  chainId: 4663,
  usdg: USDG,
  receiver: RECEIVER,
  minValue: 1_000_000n,
  maxValue: 10_000_000_000n,
  now: NOW,
  minRemainingSeconds: 120n,
  maxRemainingSeconds: 86_400n,
};

async function signed(
  overrides: Partial<UsdgAuthorization> = {},
  signer = payer,
  chainId = 4663,
): Promise<UsdgAuthorization> {
  const base = {
    from: payer.address,
    to: RECEIVER,
    value: 5_000_000n,
    validAfter: 0n,
    validBefore: NOW + 3_600n,
    nonce: `0x${"ab".repeat(32)}` as Hex,
    signature: "0x" as Hex,
    ...overrides,
  };
  const signature = await signer.signTypedData(usdgTypedData(chainId, USDG, base));
  return { ...base, signature: overrides.signature ?? signature };
}

async function codeOf(p: Promise<void>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (err) {
    return err instanceof AuthorizationError ? err.code : `UNEXPECTED: ${String(err)}`;
  }
}

describe("USDG authorization checks", () => {
  it("accepts a well-formed authorization from the payer", async () => {
    expect(await codeOf(checkAuthorizationOffchain(await signed(), policy))).toBe("OK");
  });

  it("rejects each policy violation with its own code", async () => {
    const cases: Array<[Partial<UsdgAuthorization>, string]> = [
      [{ to: stranger.address }, "WRONG_RECIPIENT"],
      [{ value: 999_999n }, "VALUE_TOO_LOW"],
      [{ value: 10_000_000_001n }, "VALUE_TOO_HIGH"],
      [{ validAfter: NOW + 10n }, "NOT_YET_VALID"],
      [{ validBefore: NOW + 60n }, "EXPIRES_TOO_SOON"],
      [{ validBefore: NOW + 90_000n }, "EXPIRES_TOO_LATE"],
      [{ signature: "0xdeadbeef" as Hex }, "BAD_SIGNATURE"],
    ];
    for (const [patch, code] of cases) {
      expect(await codeOf(checkAuthorizationOffchain(await signed(patch), policy)), code).toBe(code);
    }
  });

  it("rejects a nonce that is not 32 bytes", async () => {
    const a = await signed();
    expect(await codeOf(checkAuthorizationOffchain({ ...a, nonce: "0x1234" as Hex }, policy))).toBe(
      "BAD_NONCE",
    );
  });

  it("rejects a signature made by someone other than `from`", async () => {
    expect(await codeOf(checkAuthorizationOffchain(await signed({}, stranger), policy))).toBe(
      "SIGNER_MISMATCH",
    );
  });

  it("rejects a signature made for another chain", async () => {
    expect(await codeOf(checkAuthorizationOffchain(await signed({}, payer, 46630), policy))).toBe(
      "SIGNER_MISMATCH",
    );
  });

  it("rejects a signed message whose amount was changed afterwards", async () => {
    const a = await signed();
    expect(await codeOf(checkAuthorizationOffchain({ ...a, value: a.value + 1n }, policy))).toBe(
      "SIGNER_MISMATCH",
    );
  });

  it("splits a signature into v, r, s for the contract call", async () => {
    const a = await signed();
    const { v } = splitSignature(a.signature);
    expect([27, 28]).toContain(v);
    const args = transferWithAuthorizationArgs(a);
    expect(args).toHaveLength(9);
    expect(args[6]).toBe(v);
  });
});
