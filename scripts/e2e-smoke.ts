/**
 * End-to-end smoke test against a running API (real database, real chain).
 * Uses a fresh throwaway wallet each run; it never needs funds and never sends
 * a transaction.
 *
 *   API_URL=http://127.0.0.1:8810 APP_ORIGIN=http://localhost:5173 npx tsx scripts/e2e-smoke.ts
 */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { usdgTypedData, type UsdgAuthorization } from "@noderune/chain";

const API = process.env.API_URL ?? "http://127.0.0.1:8810";
const ORIGIN = process.env.APP_ORIGIN ?? "http://localhost:5173";
const wallet = privateKeyToAccount(generatePrivateKey());
let cookie = "";
let failures = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
}

async function call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" ? {} : { origin: ORIGIN }),
      ...(cookie ? { cookie } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: parse(text), headers: res.headers };
}

// Every check below names the fields it expects, so an answer of the wrong shape fails there.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const health = await call("GET", "/api/health");
check("health", health.status === 200 && health.json.ok === true);

const info = await call("GET", "/api/v1/payment-info");
check("payment-info", info.status === 200 && info.json.chainId > 0, info.json);
const { chainId, receiver, usdg } = info.json as {
  chainId: number;
  receiver: `0x${string}`;
  usdg: `0x${string}`;
};

check("me without session is 401", (await call("GET", "/api/v1/me")).status === 401);

const nonceRes = await call("GET", "/api/v1/auth/nonce");
check("nonce", nonceRes.status === 200 && typeof nonceRes.json.nonce === "string");
const message = createSiweMessage({
  address: wallet.address,
  chainId,
  domain: nonceRes.json.domain,
  nonce: nonceRes.json.nonce,
  uri: nonceRes.json.uri,
  version: "1",
  issuedAt: new Date(),
  statement: "Sign in to Noderune.",
});

const crossOrigin = await call(
  "POST",
  "/api/v1/auth/verify",
  { message, signature: await wallet.signMessage({ message }) },
  { origin: "https://evil.example" },
);
check("cross-origin sign-in is refused", crossOrigin.status === 403);

const login = await call("POST", "/api/v1/auth/verify", {
  message,
  signature: await wallet.signMessage({ message }),
});
check("SIWE sign-in", login.status === 200 && login.json.address === wallet.address, login.json);
cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
check(
  "session cookie is HttpOnly + SameSite=Strict",
  /HttpOnly/i.test(login.headers.get("set-cookie") ?? "") &&
    /SameSite=Strict/i.test(login.headers.get("set-cookie") ?? ""),
);

const replay = await call("POST", "/api/v1/auth/verify", {
  message,
  signature: await wallet.signMessage({ message }),
});
check(
  "nonce replay is refused",
  replay.status === 401 && replay.json.reason === "unknown_nonce",
  replay.json,
);

const me = await call("GET", "/api/v1/me");
check("me", me.status === 200 && me.json.balanceUsd === "0.00", me.json);

const deposits = await call("GET", "/api/v1/deposits");
check(
  "deposits (with live chain view)",
  deposits.status === 200 && deposits.json.chain !== null,
  deposits.json.chain,
);

// A real, correctly signed EIP-3009 authorization from a wallet with no USDG.
// The API must accept the signature offline and the on-chain dry run must then
// fail on the balance, which also proves the EIP-712 domain matches the token.
const now = BigInt(Math.floor(Date.now() / 1000));
const auth: UsdgAuthorization = {
  from: wallet.address,
  to: receiver,
  value: 5_000_000n,
  validAfter: 0n,
  validBefore: now + 3_600n,
  nonce: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`,
  signature: "0x",
};
auth.signature = await wallet.signTypedData(usdgTypedData(chainId, usdg, auth));
const topup = await call(
  "POST",
  "/api/v1/topup/usdg",
  Object.fromEntries(Object.entries(auth).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
);
check(
  "unfunded USDG authorization is refused by the on-chain dry run",
  topup.status === 422 && topup.json.code === "WOULD_REVERT",
  topup.json,
);

const badSig = await call("POST", "/api/v1/topup/usdg", {
  ...Object.fromEntries(Object.entries(auth).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
  value: "6000000",
});
check(
  "tampered authorization is refused offline",
  badSig.status === 422 && badSig.json.code === "SIGNER_MISMATCH",
  badSig.json,
);

const logout = await call("POST", "/api/v1/auth/logout", {});
check("logout", logout.status === 200);
check("session is revoked", (await call("GET", "/api/v1/me")).status === 401);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
