import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BOARD_HASH, BOARD_URL } from "./setups.js";

const FILE = fileURLToPath(new URL("../../../web/public/machine/board-1.mjs", import.meta.url));
const KEY = `ndr_${"k".repeat(43)}`;

/** Stands in for OpenCode: does what the last line of the task says. */
const AGENT = `
import { writeFileSync } from "node:fs";
const say = (e) => console.log(JSON.stringify({ sessionID: "ses_1", ...e }));
const text = process.argv.at(-1).split("\\n").at(-1);
const [what, file, content] = text.split(" ");
say({ type: "step_start" });
if (what === "write") {
  writeFileSync(file, content);
  say({ type: "tool_use", part: { tool: "write", state: { status: "completed", input: { path: process.cwd() + "/" + file }, output: "ok" } } });
}
if (what === "fail") say({ type: "error", error: { message: "No balance left" } });
if (what === "args") say({ type: "text", part: { text: process.argv.slice(2).join(" ") + " key:" + process.env.NODERUNE_KEY } });
if (what === "hang") setInterval(() => {}, 1000);
else say({ type: "step_finish", part: { cost: 0.01 } });
`;

it("machines download exactly this file", () => {
  expect(BOARD_URL).toBe("https://noderune.com/machine/board-1.mjs");
  expect(createHash("sha256").update(readFileSync(FILE)).digest("hex")).toBe(BOARD_HASH);
});

describe("task board", () => {
  let home: string;
  let board: ChildProcess;
  let api: Server;
  let base: string;
  let token: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "board-"));
    writeFileSync(join(home, "agent.mjs"), AGENT);
    api = createServer((req, res) => {
      const wrong = req.method === "POST" && req.headers.authorization !== `Bearer ${KEY}`;
      res
        .writeHead(req.method === "GET" ? 200 : wrong ? 401 : 400)
        .end(JSON.stringify({ data: [{ id: "a/b" }] }));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    board = spawn(process.execPath, [FILE], {
      env: {
        ...process.env,
        BOARD_HOME: home,
        BOARD_PORT: "0",
        BOARD_API: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
        BOARD_AGENT: JSON.stringify([process.execPath, join(home, "agent.mjs")]),
      },
    });
    const line = await new Promise<string>((r) => board.stdout!.once("data", (d: Buffer) => r(d.toString())));
    [base, token] = line.trim().split("/#") as [string, string];
  });
  afterAll(async () => {
    const gone = new Promise((r) => board.once("exit", r));
    board.kill();
    await gone;
    api.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const ask = async (method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/api/${path}`, {
      method,
      headers: { "x-board-token": token, ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: (await r.json()) as any };
  };
  const task = async (id: number) =>
    (await ask("GET", "state")).body.tasks.find((t: { id: number }) => t.id === id);
  const settled = async (id: number) => {
    await expect
      .poll(async () => (await task(id)).status, { timeout: 15_000 })
      .not.toMatch(/waiting|working/);
    return task(id);
  };
  const add = async (text: string) =>
    (await ask("POST", "tasks", { repo: "demo", model: "a/b", text })).body.id as number;
  const main = (file: string) => join(home, "work", "demo", file);

  it("answers only to the link's owner, on its own address", async () => {
    expect((await ask("GET", "state", undefined, { "x-board-token": "guess" })).status).toBe(401);
    const { port } = new URL(base);
    // fetch() does not let a page choose the host, so ask the way an attacker's own name for 127.0.0.1 would.
    const { request } = await import("node:http");
    const status = await new Promise((r) =>
      request({ port, host: "127.0.0.1", path: "/", headers: { host: `evil.example:${port}` } }, (res) => {
        res.resume();
        r(res.statusCode);
      }).end(),
    );
    expect(status).toBe(403);
    const page = await fetch(base);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await page.text()).not.toContain(token);
  });

  it("takes only a key that works, and never shows it", async () => {
    expect((await ask("POST", "key", { key: "sk-123" })).status).toBe(400);
    expect((await ask("POST", "key", { key: `ndr_${"x".repeat(43)}` })).status).toBe(400);
    expect((await ask("POST", "key", { key: KEY })).status).toBe(200);
    expect(JSON.stringify((await ask("GET", "state")).body)).not.toContain(KEY);
  });

  it("keeps projects inside its own folder", async () => {
    for (const body of [
      { name: "../x" },
      { name: ".git" },
      { name: "-x" },
      { url: "ext::sh -c id" },
      { url: "--upload-pack=id" },
      { url: "file:///etc" },
    ])
      expect((await ask("POST", "repos", body)).status).toBe(400);
    expect((await ask("POST", "repos", { name: "demo" })).body).toEqual({ name: "demo" });
    expect((await ask("POST", "tasks", { repo: "../..", model: "a/b", text: "x" })).status).toBe(400);
  });

  it("works on a branch, and changes the project only when accepted", async () => {
    const id = await add("write a.txt one");
    expect(await settled(id)).toMatchObject({ status: "review", cost: 0.01, note: "" });
    expect(existsSync(main("a.txt"))).toBe(false);
    const full = (await ask("GET", `task/${id}`)).body;
    expect(full.diff).toContain("+one");
    expect(full.steps.map((s: { about?: string }) => s.about)).toContain("a.txt");
    await ask("POST", `again/${id}`, { text: "write b.txt two" });
    await settled(id);
    expect((await ask("GET", `patch/${id}`)).body.patch).toContain("+two");
    expect((await ask("POST", `accept/${id}`, {})).status).toBe(200);
    expect(readFileSync(main("a.txt"), "utf8") + readFileSync(main("b.txt"), "utf8")).toBe("onetwo");
    expect((await ask("GET", `task/${id}`)).body.diff).toContain("+one");
    expect((await ask("POST", `again/${id}`, { text: "more" })).status).toBe(409);
  });

  it("leaves the project alone when two tasks disagree", async () => {
    const [one, two] = [await add("write c.txt one"), await add("write c.txt two")];
    await settled(two);
    expect((await ask("POST", `accept/${one}`, {})).status).toBe(200);
    expect((await ask("POST", `accept/${two}`, {})).body.error).toContain("does not fit");
    expect(readFileSync(main("c.txt"), "utf8")).toBe("one");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: main("") })
        .toString()
        .trim();
    expect(git("status", "--porcelain")).toBe("");
    expect((await ask("POST", `discard/${two}`, {})).status).toBe(200);
    expect(git("branch", "--format=%(refname:short)")).toBe("main");
  });

  it("says why a task failed, and goes on with the next", async () => {
    const [bad, good] = [await add("fail"), await add("args")];
    expect(await settled(bad)).toMatchObject({ status: "failed", note: "No balance left" });
    expect((await ask("POST", `accept/${bad}`, {})).status).toBe(400);
    expect((await settled(good)).status).toBe("review");
    const said = (await ask("GET", `task/${good}`)).body.steps.at(-1).text;
    expect(said).toMatch(/^run --standalone --auto --format json --model noderune\/a\/b -- .*key:ndr_k+$/s);
  });

  it("stops a running task", async () => {
    const id = await add("hang");
    await expect.poll(async () => (await task(id)).status).toBe("working");
    await ask("POST", `stop/${id}`, {});
    expect(await settled(id)).toMatchObject({ status: "stopped" });
  });
});
