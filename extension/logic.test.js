import { describe, expect, it } from "vitest";
import { isLocal, judge, noAnswer, plan, textOf } from "./logic.js";

const ME = "0x1111111111111111111111111111111111111111";
const APP = "0x3333333333333333333333333333333333333333";
const HERE = "0x1237";
const on = (method, params, chainId = HERE) => plan({ method, params, chainId }, "app.example");
const codes = (p) => p.findings.map((f) => f.code);

describe("what gets checked", () => {
  it("leaves requests alone that cost nothing", () => {
    expect(on("eth_chainId", [])).toBeNull();
    expect(on("eth_call", [{}])).toBeNull();
  });

  it("sends a transaction as the wallet would see it", () => {
    const tx = { from: ME, to: APP, input: "0x1234", value: "0x0", gas: "0x5208" };
    expect(on("eth_sendTransaction", [tx]).calls).toEqual([
      { path: "check/tx", body: { from: ME, to: APP, data: "0x1234", value: "0x0" } },
    ]);
  });

  it("only looks at transactions for Robinhood Chain, whichever way the chain is named", () => {
    const tx = { from: ME, to: APP };
    expect(on("eth_sendTransaction", [tx], "0x1").calls).toEqual([]);
    expect(on("eth_sendTransaction", [{ ...tx, chainId: "0xa" }], "0x1")).toMatchObject({
      calls: [],
      findings: [],
    });
  });

  it("checks, and says so, when the site and the wallet don't name the same network", () => {
    const tx = { from: ME, to: APP };
    for (const [named, wallet] of [
      ["0x1237", "0x1"],
      ["0x1", HERE],
      ["what", "0x1"],
    ]) {
      const p = on("eth_sendTransaction", [{ ...tx, chainId: named }], wallet);
      expect(p.calls).toHaveLength(1);
      expect(codes(p)).toEqual(["NETWORK_UNCLEAR"]);
    }
    const batch = { from: ME, calls: [{ to: APP }], chainId: "0x1" };
    expect(codes(on("wallet_sendCalls", [batch]))).toEqual(["NETWORK_UNCLEAR"]);
  });

  it("checks when the wallet does not say where it is", () => {
    expect(on("eth_sendTransaction", [{ from: ME, to: APP }], null)).toMatchObject({
      calls: [{ path: "check/tx" }],
      findings: [],
    });
  });

  it("only skips the site check for names on your own network", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "192.168.1.5",
      "10.0.0.1",
      "172.16.0.1",
      "[::1]",
    ])
      expect(isLocal(host), host).toBe(true);
    for (const host of [
      "8.8.8.8",
      "172.32.0.1",
      "127.0.0.1.evil.xyz",
      "localhost.evil.xyz",
      "a_b.evil.xyz",
      "[2001:db8::1]",
    ])
      expect(isLocal(host), host).toBe(false);
  });

  it("says so when a request can't be read, instead of letting it pass", () => {
    for (const p of [
      on("eth_sendTransaction", []),
      on("eth_sendTransaction", [{ from: ME, to: "vitalik.eth" }]),
      on("eth_sendTransaction", [{ from: ME, to: APP, data: "0x123" }]),
      on("wallet_sendCalls", [{ from: ME, calls: [] }]),
      on("wallet_sendCalls", [{ from: ME, calls: Array(11).fill({ to: APP }) }]),
      on("eth_signTypedData_v4", [ME, "{not json"]),
    ])
      expect(codes(p)).toEqual(["UNREADABLE_REQUEST"]);
  });

  it("checks every call of a batch, from the wallet that sends it", () => {
    const p = on("wallet_sendCalls", [{ from: ME, calls: [{ to: APP }, { to: ME, value: "0x1" }] }]);
    expect(p.calls.map((c) => c.body)).toEqual([
      { from: ME, to: APP },
      { from: ME, to: ME, value: "0x1" },
    ]);
  });

  it("reads typed data as text or object, and for another chain only while on this one", () => {
    const typed = { domain: { chainId: 1 }, types: { A: [] }, primaryType: "A", message: {} };
    expect(on("eth_signTypedData_v4", [ME, JSON.stringify(typed)]).calls[0].path).toBe("check/typed-data");
    expect(on("eth_signTypedData_v4", [ME, typed], "0x1").calls).toEqual([]);
    const ours = { ...typed, domain: { chainId: 4663 } };
    expect(on("eth_signTypedData_v4", [ME, ours], "0x1").calls).toHaveLength(1);
  });
});

describe("plain messages", () => {
  const signIn = (host) => `${host} wants you to sign in with your Ethereum account:\n${ME}`;
  const hex = (text) => "0x" + Buffer.from(text).toString("hex");

  it("stops a sign-in that belongs to another site, in either order and in hex", () => {
    for (const params of [
      [signIn("bank.example"), ME],
      [ME, signIn("bank.example")],
      [hex(signIn("https://bank.example")), ME],
    ])
      expect(codes(on("personal_sign", params))).toEqual(["SIGN_IN_FOR_ANOTHER_SITE"]);
    expect(codes(on("personal_sign", [hex(signIn("app.example")), ME]))).toEqual([]);
    expect(codes(on("personal_sign", ["hello", ME]))).toEqual([]);
  });

  it("warns about raw data, and blocks the oldest way of signing", () => {
    expect(codes(on("personal_sign", ["0x" + "ff".repeat(32), ME]))).toEqual(["BLIND_SIGNATURE"]);
    expect(on("eth_sign", [ME, "0x00"]).findings[0].severity).toBe("block");
    expect(textOf("0xzz")).toBe("0xzz");
  });
});

describe("the verdict", () => {
  const f = (severity) => ({ code: severity, severity, message: severity });
  it("takes the worst finding, and never passes what got no answer", () => {
    expect(judge([]).verdict).toBe("ALLOW");
    expect(judge([f("warn")]).verdict).toBe("WARN");
    expect(judge([f("warn"), noAnswer("site")]).verdict).toBe("UNKNOWN");
    const r = judge([f("warn"), f("block"), noAnswer("site"), f("block")]);
    expect(r.verdict).toBe("BLOCK");
    expect(r.findings.map((x) => x.severity)).toEqual(["block", "unknown", "warn"]);
  });
});
