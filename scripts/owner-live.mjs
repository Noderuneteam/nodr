// Tries to get into the owner's page of a live site, as a stranger and as a signed-in user with a new wallet.
// Changes nothing and needs no secret. Name the owners' addresses to try to pass for them:
//   node scripts/owner-live.mjs https://noderune.com 0xOwner1 0xOwner2
import { request } from "node:https";
import { createHash, randomUUID } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

const site = new URL(process.argv[2] ?? "https://noderune.com");
const OWNERS = process.argv.slice(3);
if (OWNERS.length === 0) throw new Error("Name at least one owner address after the site.");
let failed = 0;
const ok = (name, pass, info = "") => {
  if (!pass) failed++;
  console.log(pass ? "ok  " : "FAIL", name, pass ? "" : info);
};
/** The path goes out exactly as written: fetch() would tidy it up first. */
const ask = (path, { method = "GET", cookie, body, headers = {} } = {}) =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const r = request(
      {
        host: site.hostname,
        port: 443,
        path,
        method,
        timeout: 20_000,
        headers: {
          origin: site.origin,
          ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}),
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
      },
      (res) => {
        const parts = [];
        res.on("data", (d) => parts.push(d));
        res.on("end", () =>
          resolve({ status: res.statusCode, text: Buffer.concat(parts).toString(), headers: res.headers }),
        );
      },
    );
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", reject);
    r.end(data);
  });
const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
/** Everything a visitor could compare, without what differs on every request. */
const print = (r) => {
  const { date, etag, "last-modified": _m, "set-cookie": _c, ...headers } = r.headers;
  return JSON.stringify([r.status, hash(r.text), headers]);
};

async function signIn(address, sign) {
  const { nonce } = JSON.parse((await ask("/api/v1/auth/nonce")).text);
  const message = createSiweMessage({
    address,
    chainId: 4663,
    domain: site.host,
    nonce,
    uri: site.origin,
    version: "1",
  });
  return ask("/api/v1/auth/verify", { method: "POST", body: { message, signature: await sign(message) } });
}
const user = privateKeyToAccount(generatePrivateKey());
const signedIn = await signIn(user.address, (message) => user.signMessage({ message }));
const cookie = signedIn.headers["set-cookie"]?.[0]?.split(";")[0];
ok("an ordinary wallet signs in", signedIn.status === 200 && !!cookie, signedIn.text);
const me = JSON.parse((await ask("/api/v1/me", { cookie })).text);
ok("and is not told anything about owners", !("admin" in me), JSON.stringify(me));

for (const owner of OWNERS) {
  for (const [what, sign] of [
    ["a made-up signature", async () => `0x${"11".repeat(65)}`],
    ["a long made-up signature", async () => `0x${"11".repeat(300)}`],
    ["somebody else's signature", (message) => user.signMessage({ message })],
  ]) {
    const r = await signIn(owner, sign);
    ok(
      `no sign-in as ${owner.slice(0, 6)} with ${what}`,
      r.status === 401 && !r.headers["set-cookie"],
      `${r.status} ${r.text}`,
    );
  }
}

const pages = [
  "/admin",
  "/admin/",
  "/admin/index.html",
  "/admin.html",
  "//admin",
  "//admin//",
  "/ADMIN",
  "/Admin/",
  "/%61dmin",
  "/%61dmin/index.html",
  "/admin%2findex.html",
  "/admin/%2e%2e/admin/",
  "/docs/../admin",
  "/docs/../admin/index.html",
  "/./admin/",
  "/admin/.",
  "/admin/x",
  "/admin?x=1",
  "/admin/index.html?admin=true",
  "/admin;x",
  "/admin%00",
  "/_astro/../admin/index.html",
];
const id = randomUUID();
const api = [
  ["GET", "gate"],
  ["GET", "overview"],
  ["GET", "withdrawals"],
  ["POST", `withdrawals/${id}/decision`],
  ["GET", "reports"],
  ["POST", `reports/${id}/decision`],
  ["GET", "labels"],
  ["POST", "labels"],
  ["GET", "rewards"],
  ["POST", "rewards/paid"],
  ["GET", "burns"],
  ["POST", "burns"],
].map(([m, p]) => [m, `/api/v1/admin/${p}`]);
for (const [who, c] of [
  ["a stranger", undefined],
  ["a signed-in user", cookie],
  ["a made-up cookie", "__Host-noderune_session=owner"],
]) {
  const missing = print(await ask("/no-such-page", { cookie: c }));
  for (const path of pages) {
    const r = await ask(path, { cookie: c });
    ok(
      `${who}: ${path}`,
      (r.status === 404 || r.status === 400) && !/What is yours|Owner\.[\w-]+\.js|<h1>Owner/.test(r.text),
      `${r.status} ${r.text.slice(0, 120)}`,
    );
    if (path === "/admin")
      ok(
        `${who}: the same answer as a page that doesn't exist`,
        print(r) === missing,
        `${print(r)}\n     ${missing}`,
      );
  }
  for (const [method, path] of api) {
    const r = await ask(path, { method, cookie: c, ...(method === "POST" ? { body: {} } : {}) });
    ok(
      `${who}: ${method} ${path.replace(id, "…")}`,
      r.status === 404 && r.text === '{"error":"not_found"}',
      `${r.status} ${r.text.slice(0, 120)}`,
    );
  }
}
for (const [name, headers] of Object.entries({
  "a claimed address": { "x-forwarded-for": "127.0.0.1" },
  "a claimed account": { "x-account": OWNERS[0] },
  "a claimed path": { "x-original-url": "/api/v1/admin/gate", "x-rewrite-url": "/admin" },
})) {
  for (const path of ["/admin", "/api/v1/admin/overview"])
    ok(`${name}: ${path}`, (await ask(path, { cookie, headers })).status !== 200);
}
await ask("/api/v1/auth/logout", { method: "POST", cookie, body: {} });
console.log(failed ? `${failed} FAILED` : "all closed");
process.exit(failed ? 1 : 0);
