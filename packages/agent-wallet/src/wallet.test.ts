import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WALLET_HASH, WALLET_URL } from "@noderune/compute";
import { serveMcp } from "./mcp.js";
import { openWallet, type AgentWallet } from "./wallet.js";

// Paying itself runs against real contracts in scripts/agent-wallet-local.ts.

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const FILE = at("../../../web/public/machine/wallet-2.mjs");
const SHOP = "0x4444444444444444444444444444444444444444";

describe("the published tool", () => {
  it("is the file machines check for", () => {
    expect(WALLET_URL.endsWith("/machine/wallet-2.mjs")).toBe(true);
    expect(createHash("sha256").update(readFileSync(FILE)).digest("hex")).toBe(WALLET_HASH);
  });

  it("is built from this source", () => {
    const before = readFileSync(FILE, "utf8");
    const { scripts } = JSON.parse(readFileSync(at("../package.json"), "utf8")) as {
      scripts: { build: string };
    };
    const out = join(mkdtempSync(join(tmpdir(), "wallet-build-")), "wallet.mjs");
    try {
      const args = [...scripts.build.matchAll(/--banner:js="([^"]*)"|(\S+)/g)].map((m) =>
        m[1] === undefined ? m[2]! : `--banner:js=${m[1]}`,
      );
      const esbuild = at("../../../node_modules/esbuild/bin/esbuild");
      // A script on Windows. Elsewhere its installation puts the program itself there.
      const script = readFileSync(esbuild).subarray(0, 2).toString() === "#!";
      execFileSync(
        script ? process.execPath : esbuild,
        [
          ...(script ? [esbuild] : []),
          ...args.slice(1).map((a) => (a.startsWith("--outfile=") ? `--outfile=${out}` : a)),
        ],
        { cwd: at(".."), stdio: "pipe" },
      );
      // Not toBe on the text: a difference would print the whole file.
      expect(readFileSync(out, "utf8") === before).toBe(true);
    } finally {
      rmSync(join(out, ".."), { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the agent's side", () => {
  let home: string;
  let asked: number;
  let wallet: AgentWallet;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "wallet-"));
    asked = 0;
    wallet = openWallet({
      home,
      rpcUrl: "http://127.0.0.1:1",
      apiUrl: "http://127.0.0.1:1",
      fetch: (async () => {
        asked++;
        return Response.json({ allowed: false, findings: [{ severity: "warn", message: "Looks odd." }] });
      }) as typeof fetch,
    });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const connected = () =>
    writeFileSync(join(home, "wallet.json"), JSON.stringify({ wallet: SHOP, known: [] }));

  it("keeps the key it made, and never replaces one it cannot read", () => {
    expect(wallet.address()).toBe(wallet.address());
    writeFileSync(join(home, "agent.key"), "broken");
    expect(() => wallet.address()).toThrow(/cannot be read/);
    expect(readFileSync(join(home, "agent.key"), "utf8")).toBe("broken");
  });

  it("asks for a wallet first", async () => {
    await expect(wallet.pay({ amount: "1", currency: "USDG", to: SHOP })).rejects.toThrow(/No wallet yet/);
    expect(existsSync(join(home, "wallet.json"))).toBe(false);
  });

  it("refuses what it cannot read before asking anyone", async () => {
    connected();
    const bad = [
      { amount: "0", currency: "USDG", to: SHOP },
      { amount: "0.0000001", currency: "USDG", to: SHOP },
      { amount: "1e3", currency: "USDG", to: SHOP },
      { amount: "-1", currency: "USDG", to: SHOP },
      { amount: "1", currency: "dollars", to: SHOP },
      { amount: "1", currency: "0x0000000000000000000000000000000000000000", to: SHOP },
      { amount: "1", currency: "USDG", to: "shop.eth" },
      { amount: "1", currency: "USDG", to: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d169" },
    ];
    for (const p of bad) await expect(wallet.pay(p)).rejects.toThrow();
    expect(asked).toBe(0);
  });

  it("says why a payment was refused", async () => {
    connected();
    await expect(wallet.pay({ amount: "1", currency: "usdg", to: SHOP })).rejects.toThrow(
      "Refused by the check. Nothing was paid. Looks odd.",
    );
    expect(asked).toBe(1);
  });

  it("speaks the Model Context Protocol", async () => {
    const [input, output] = [new PassThrough(), new PassThrough()];
    let said = "";
    output.on("data", (d: Buffer) => (said += d.toString()));
    const done = serveMcp(wallet, input, output);
    const lines = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "wallet_pay", arguments: { amount: 1 } } },
      { id: 4, method: "nothing" },
      { id: 5, method: "tools/call", params: { name: "other" } },
    ];
    input.end(`${lines.map((l) => JSON.stringify(l)).join("\n")}\nnot json\n`);
    await done;
    const answers = said
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: number | null; result?: never; error?: { code: number } });
    const of = (id: number | null) => answers.find((a) => a.id === id)!;
    expect(answers).toHaveLength(6);
    expect(of(1).result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "noderune-wallet" },
    });
    expect((of(2).result as unknown as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual([
      "wallet_status",
      "wallet_pay",
      "wallet_topup",
    ]);
    expect(of(3).result).toMatchObject({ isError: true });
    expect(of(4).error?.code).toBe(-32601);
    expect(of(5).result).toMatchObject({ isError: true });
    expect(of(null).error?.code).toBe(-32700);
  });
});
