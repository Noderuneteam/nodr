// The Noderune task board. It runs on the machine you rented and answers on that machine only.
// You write tasks, a coding agent (OpenCode) works through them one by one, each on a git branch of its own.
// No packages needed: node board-1.mjs
//
// Published as it is at https://noderune.com/machine/board-1.mjs. Machines check its hash before running it.

import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const HOME = process.env.BOARD_HOME ?? homedir();
const PORT = Number(process.env.BOARD_PORT ?? 8720);
const API = process.env.BOARD_API ?? "https://noderune.com/api/ai/v1";
/** The command in front of the agent's own arguments. */
const AGENT = JSON.parse(process.env.BOARD_AGENT ?? '["opencode"]');

const WORK = join(HOME, "work");
const TREES = join(HOME, "tasks");
const DATA = join(HOME, ".noderune");
const LOGS = join(DATA, "logs");
const STATE = join(DATA, "tasks.json");
const KEY = join(DATA, "key");
const TOKEN = join(DATA, "board-token");
const CONFIG = join(DATA, "opencode.json");

const TURN_MS = 60 * 60_000;
const MAX_TEXT = 8_000;
const MAX_SHOWN = 400_000;
const FIRST_MODEL = "z-ai/glm-5.3";
const RULES =
  "You work alone on this and nobody can answer questions, so decide for yourself and say what you decided. " +
  "Stay inside this folder. If there are tests, run them. Do not commit or push: that happens after you.\n\n";

for (const dir of [WORK, TREES, DATA, LOGS]) mkdirSync(dir, { recursive: true, mode: 0o700 });
if (!existsSync(TOKEN)) writeFileSync(TOKEN, randomBytes(24).toString("base64url"), { mode: 0o600 });
const token = readFileSync(TOKEN, "utf8").trim();

class Refused extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---- Tasks ----

const tasks = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : [];
function save() {
  writeFileSync(STATE + ".new", JSON.stringify(tasks), { mode: 0o600 });
  renameSync(STATE + ".new", STATE);
}
for (const t of tasks)
  if (t.status === "working")
    Object.assign(t, { status: "stopped", note: "The board was restarted while this was running." });
save();

const taskOf = (id) => {
  const t = tasks.find((x) => x.id === Number(id));
  if (!t) throw new Refused("There is no such task.", 404);
  return t;
};
const branchOf = (t) => `task/${t.id}`;
const treeOf = (t) => join(TREES, String(t.id));
const logOf = (t) => join(LOGS, `${t.id}.jsonl`);
const log = (t, entry) => appendFileSync(logOf(t), JSON.stringify(entry) + "\n", { mode: 0o600 });

// ---- Git ----

const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:ssh" };
const AUTHOR = ["-c", "user.name=Noderune task board", "-c", "user.email=board@localhost"];
const git = (cwd, args, timeout = 60_000) =>
  new Promise((resolve, reject) =>
    execFile("git", args, { cwd, env: gitEnv, timeout, maxBuffer: 64 << 20 }, (err, out, said) =>
      err ? reject(new Refused(`git: ${(said || out || err.message).trim().slice(-600)}`)) : resolve(out),
    ),
  );

const repoNames = () =>
  readdirSync(WORK, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(WORK, d.name, ".git")))
    .map((d) => d.name);
function repoOf(name) {
  if (!repoNames().includes(name)) throw new Refused("That project is not on this machine.");
  return join(WORK, name);
}

async function addRepo({ url, name }) {
  const from = typeof url === "string" ? url.trim() : "";
  if (from && !/^(https:\/\/|ssh:\/\/|git@)[^\s]+$/.test(from))
    throw new Refused("Use an address that starts with https:// or git@.");
  const wanted = (from ? basename(from.replace(/\/+$/, ""), ".git") : String(name ?? "")).trim();
  const called = wanted.split(":").at(-1);
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,60}$/.test(called))
    throw new Refused("Give the project a short name: letters, numbers, dots and dashes.");
  const dir = join(WORK, called);
  if (existsSync(dir)) throw new Refused(`There is already a project called ${called}.`);
  try {
    if (from) await git(WORK, ["clone", "--", from, dir], 10 * 60_000);
    else {
      await git(WORK, ["init", "-q", "-b", "main", "--", dir]);
      await git(dir, [...AUTHOR, "commit", "-q", "--allow-empty", "-m", "Start"]);
    }
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    if (/could not read Username|Permission denied|not found/i.test(err.message))
      throw new Refused(
        "Git found no such project, or it is private. For a private one, log in to git on the machine first.",
      );
    throw err;
  }
  return { name: called };
}

// ---- The agent ----

/** What is running now: its task and process. One at a time, so two agents never fight over the machine. */
let running = null;

function agentEvent(t, line) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  if (e.sessionID) t.session = e.sessionID;
  const p = e.part ?? {};
  if (e.type === "text" && p.text) log(t, { kind: "says", text: p.text });
  else if (e.type === "tool_use") {
    const input = p.state?.input ?? {};
    const tree = treeOf(t) + "/";
    const about = input.command ?? input.path ?? input.filePath ?? input.pattern ?? input.url ?? "";
    log(t, {
      kind: "did",
      tool: String(p.tool ?? "tool"),
      about: String(about).replaceAll(tree, "").slice(0, 600),
      failed: p.state?.status === "error",
      output: String(p.state?.output ?? p.state?.error ?? "").slice(0, 6_000),
    });
  } else if (e.type === "step_finish") t.cost += Number(p.cost) || 0;
  else if (e.type === "error") {
    const said = e.error?.data?.message ?? e.error?.message ?? "The agent stopped with an error.";
    t.note = String(said).slice(0, 600);
    log(t, { kind: "error", text: t.note });
  }
}

/** Read by OpenCode on top of your own settings. The key itself stays out of the file. */
const writeConfig = (model) =>
  writeFileSync(
    CONFIG,
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      providers: {
        noderune: {
          name: "Noderune",
          env: ["NODERUNE_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: API },
          models: { [model]: {} },
        },
      },
    }),
  );

function runAgent(t, text) {
  writeConfig(t.model);
  return new Promise((resolve) => {
    const [command, ...first] = AGENT;
    const args = [...first, "run", "--standalone", "--auto", "--format", "json"];
    args.push("--model", `noderune/${t.model}`, ...(t.session ? ["--session", t.session] : []));
    const child = spawn(command, [...args, "--", RULES + text], {
      cwd: treeOf(t),
      env: { ...gitEnv, OPENCODE_CONFIG: CONFIG, NODERUNE_KEY: readFileSync(KEY, "utf8").trim() },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    running.child = child;
    const timer = setTimeout(() => {
      t.note = "Stopped after an hour. Split the task, or ask it to go on.";
      endAgent(child);
    }, TURN_MS);
    let complaint = "";
    child.stderr.on("data", (d) => (complaint = (complaint + d).slice(-600)));
    createInterface({ input: child.stdout }).on("line", (line) => agentEvent(t, line));
    child.on("error", (err) => (complaint = err.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !t.note) t.note = complaint.trim() || "The agent stopped with an error.";
      resolve(code === 0 && !t.note);
    });
  });
}

/** The agent starts programs of its own, so the whole group has to go. */
function endAgent(child) {
  const signal = (name) => {
    try {
      process.kill(-child.pid, name);
    } catch {
      child.kill(name);
    }
  };
  signal("SIGTERM");
  setTimeout(() => child.exitCode === null && child.signalCode === null && signal("SIGKILL"), 5_000).unref();
}

async function work(t) {
  Object.assign(t, { status: "working", note: "", started: Date.now(), ended: null });
  save();
  let fine = false;
  try {
    const repo = repoOf(t.repo);
    if (!existsSync(treeOf(t))) {
      t.base = (await git(repo, ["rev-parse", "HEAD"])).trim();
      await git(repo, ["worktree", "add", "-q", "-b", branchOf(t), treeOf(t), t.base]);
    }
    const text = t.turns.at(-1);
    log(t, { kind: "asked", text });
    if (!running.stopped) fine = await runAgent(t, text);
    await git(treeOf(t), ["add", "-A"]);
    if (await git(treeOf(t), ["status", "--porcelain"]))
      await git(treeOf(t), [
        ...AUTHOR,
        "commit",
        "-q",
        "--no-verify",
        "-m",
        text.split("\n")[0].slice(0, 72),
      ]);
  } catch (err) {
    fine = false;
    t.note ||= err.message;
  }
  t.ended = Date.now();
  t.status = running.stopped ? "stopped" : fine ? "review" : "failed";
  if (running.stopped) t.note = "You stopped it.";
}

function next() {
  if (running || !existsSync(KEY)) return;
  const t = tasks.find((x) => x.status === "waiting");
  if (!t) return;
  running = { task: t, child: null, stopped: false };
  void work(t).finally(() => {
    running = null;
    save();
    next();
  });
}

// ---- What the page can ask for ----

const textOf = (v) => {
  const text = typeof v === "string" ? v.trim() : "";
  if (!text) throw new Refused("Say what should be done.");
  if (text.length > MAX_TEXT)
    throw new Refused("That is too long. Put the details in a file of the project.");
  return text;
};
const atRest = (t) => {
  if (t.status === "working" || t.status === "waiting") throw new Refused("Stop the task first.", 409);
  if (t.status === "accepted" || t.status === "discarded") throw new Refused("This task is closed.", 409);
};

let models = { at: 0, list: [] };
async function modelList() {
  if (Date.now() - models.at > 10 * 60_000) {
    models = { ...models, at: Date.now() };
    try {
      const r = await fetch(`${API}/models`, { signal: AbortSignal.timeout(8_000) });
      const { data } = await r.json();
      models.list = data.map((m) => ({ id: String(m.id), name: String(m.name ?? m.id) }));
    } catch {
      models.at = 0;
    }
  }
  return models.list.length ? models.list : [{ id: FIRST_MODEL, name: "GLM 5.3" }];
}

async function saveKey({ key }) {
  const k = typeof key === "string" ? key.trim() : "";
  if (!/^ndr_[A-Za-z0-9_-]{43}$/.test(k))
    throw new Refused("That is not a Noderune key. It starts with ndr_ and is made at noderune.com/ai.");
  // An empty request costs nothing, and only a wrong key is answered with 401.
  const r = await fetch(`${API}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${k}`, "content-type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Refused("Noderune could not be reached. Try again in a minute.");
  });
  if (r.status === 401) throw new Refused("This key is wrong or was switched off.");
  writeFileSync(KEY, k, { mode: 0o600 });
  next();
}

const removeTree = async (t) => {
  if (!existsSync(treeOf(t))) return;
  await git(join(WORK, t.repo), ["worktree", "remove", "--force", treeOf(t)]);
};

const routes = {
  "GET state": async () => ({
    ready: existsSync(KEY),
    repos: repoNames(),
    models: await modelList(),
    firstModel: FIRST_MODEL,
    tasks: tasks.map(({ session: _s, base: _b, turns, ...t }) => ({ ...t, text: turns[0] })),
  }),
  "POST key": saveKey,
  "POST repos": addRepo,
  "POST tasks": async ({ repo, text, model }) => {
    repoOf(repo);
    if (!(await modelList()).some((m) => m.id === model)) throw new Refused("Pick one of the models.");
    const id = (tasks.at(-1)?.id ?? 0) + 1;
    tasks.push({ id, repo, model, turns: [textOf(text)], status: "waiting", note: "", cost: 0 });
    save();
    next();
    return { id };
  },
  "GET task": async (_, id) => {
    const t = taskOf(id);
    const steps = existsSync(logOf(t))
      ? readFileSync(logOf(t), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
      : [];
    let diff = "";
    if (t.base && t.status !== "discarded" && t.status !== "working") {
      const range = t.status === "accepted" ? `${t.base}..${t.tip}` : `${t.base}..${branchOf(t)}`;
      diff = await git(join(WORK, t.repo), ["diff", "--no-ext-diff", "--no-color", range]).catch(() => "");
    }
    return { id: t.id, turns: t.turns, steps: steps.slice(-400), diff: diff.slice(0, MAX_SHOWN) };
  },
  "GET patch": async (_, id) => {
    const t = taskOf(id);
    if (!t.base || t.status === "discarded") throw new Refused("There is nothing to download.");
    const end = t.tip ?? branchOf(t);
    return { patch: await git(join(WORK, t.repo), ["format-patch", "--stdout", `${t.base}..${end}`]) };
  },
  "POST stop": (_, id) => {
    const t = taskOf(id);
    if (running?.task === t) {
      running.stopped = true;
      if (running.child) endAgent(running.child);
    } else if (t.status === "waiting") {
      Object.assign(t, { status: "stopped", note: "You stopped it before it started." });
      save();
    }
  },
  "POST again": ({ text }, id) => {
    const t = taskOf(id);
    atRest(t);
    const more = textOf(text);
    t.turns.push(more);
    Object.assign(t, { status: "waiting", note: "" });
    save();
    next();
  },
  "POST accept": async (_, id) => {
    const t = taskOf(id);
    atRest(t);
    if (!t.base) throw new Refused("It has not changed anything.");
    const repo = repoOf(t.repo);
    const tip = (await git(repo, ["rev-parse", branchOf(t)])).trim();
    if (tip === t.base) throw new Refused("It has not changed anything.");
    try {
      await git(repo, [...AUTHOR, "merge", "--no-edit", branchOf(t)]);
    } catch (err) {
      await git(repo, ["merge", "--abort"]).catch(() => {});
      throw new Refused(
        `It does not fit on top of the other changes. Ask it to sort that out. ${err.message}`,
      );
    }
    Object.assign(t, { status: "accepted", tip, note: "" });
    save();
    await removeTree(t);
    await git(repo, ["branch", "-d", branchOf(t)]).catch(() => {});
  },
  "POST discard": async (_, id) => {
    const t = taskOf(id);
    atRest(t);
    await removeTree(t);
    if (t.base) await git(join(WORK, t.repo), ["branch", "-D", branchOf(t)]).catch(() => {});
    Object.assign(t, { status: "discarded", note: "" });
    save();
  },
};

// Adding, accepting and throwing away change the same repositories, so they wait for each other.
let line = Promise.resolve();
const inLine = (job) => {
  const done = line.then(job);
  line = done.catch(() => {});
  return done;
};

// ---- The server ----

const allowed = (given) => {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

async function bodyOf(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 100_000) throw new Refused("That is too long.", 413);
    parts.push(part);
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString() || "{}");
    if (body && typeof body === "object") return body;
  } catch {
    // Answered below.
  }
  throw new Refused("That could not be read.");
}

async function answer(req, res) {
  // A website in the same browser can reach this address too. It knows neither the token nor the right host.
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (host !== "127.0.0.1" && host !== "localhost") throw new Refused("Open this at http://127.0.0.1.", 403);
  const { pathname } = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && pathname === "/") {
    const nonce = randomBytes(16).toString("base64");
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; ` +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    return res.end(page(nonce));
  }
  if (!allowed(req.headers["x-board-token"]))
    throw new Refused("Open the link that noderune shows you.", 401);
  const [, , what, id] = pathname.split("/");
  const route = pathname.startsWith("/api/") && routes[`${req.method} ${what}`];
  if (!route) throw new Refused("There is nothing here.", 404);
  const body = req.method === "POST" ? await bodyOf(req) : {};
  const changesGit = ["repos", "accept", "discard"].includes(what);
  const result = await (changesGit ? inLine(() => route(body, id)) : route(body, id));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(result ?? { ok: true }));
}

const server = createServer((req, res) => {
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  answer(req, res).catch((err) => {
    if (!(err instanceof Refused)) console.error(err);
    const status = err instanceof Refused ? err.status : 500;
    if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ error: err instanceof Refused ? err.message : "Something broke on the board." }),
    );
  });
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${server.address().port}/#${token}`);
  next();
});

// ---- The page ----

/** Runs in the browser. Everything that comes from the agent or a project is set as text, never as HTML. */
function client() {
  const $ = (id) => document.getElementById(id);
  const make = (tag, set = {}, ...inside) => {
    const el = Object.assign(document.createElement(tag), set);
    el.append(...inside);
    return el;
  };
  const token = location.hash.slice(1) || sessionStorage.getItem("token") || "";
  sessionStorage.setItem("token", token);
  history.replaceState(null, "", location.pathname);

  async function ask(method, path, body) {
    const r = await fetch(`/api/${path}`, {
      method,
      headers: { "x-board-token": token, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(() => null);
    if (!r) throw new Error("The machine does not answer. Is the SSH window still open?");
    const answer = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(answer.error ?? "That did not work.");
    return answer;
  }

  const GROUPS = [
    ["Look at these", ["review", "failed", "stopped"]],
    ["Working", ["working"]],
    ["Waiting", ["waiting"]],
    ["Closed", ["accepted", "discarded"]],
  ];
  const WORDS = {
    review: "Ready for you",
    failed: "Did not finish",
    stopped: "Stopped",
    working: "Working on it",
    waiting: "Waits for its turn",
    accepted: "Accepted",
    discarded: "Thrown away",
  };
  let state = null;
  let open = null;
  let shown = "";

  const money = (n) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`;
  const took = (t) => {
    const s = Math.round(((t.ended ?? Date.now()) - t.started) / 1000);
    return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
  };

  /** Runs what a button does and shows its answer next to it. */
  const press = (button, says, job) => async (e) => {
    e?.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    says.textContent = "";
    try {
      await job();
    } catch (err) {
      says.textContent = err.message;
    }
    button.disabled = false;
    await refresh();
  };
  const form = (id, job) => {
    const f = $(id);
    const button = f.querySelector("button");
    f.addEventListener("submit", (e) => press(button, f.querySelector(".says"), job)(e));
  };

  function options(select, list) {
    const now = list.map((o) => o.id).join("\n");
    if (select.dataset.now === now) return;
    const before = select.value;
    select.dataset.now = now;
    select.replaceChildren(...list.map((o) => make("option", { value: o.id, textContent: o.name })));
    if (list.some((o) => o.id === before)) select.value = before;
  }

  function drawList() {
    const groups = GROUPS.map(([title, kinds]) => {
      const some = state.tasks.filter((t) => kinds.includes(t.status));
      if (title !== "Waiting") some.reverse();
      if (!some.length) return "";
      const rows = some.map((t) => {
        const b = make(
          "button",
          { type: "button", className: "row" },
          make("strong", { textContent: t.text }),
        );
        const bits = [t.repo, WORDS[t.status], t.started ? took(t) : "", t.cost ? money(t.cost) : ""];
        b.append(make("span", { textContent: bits.filter(Boolean).join(", ") }));
        b.dataset.status = t.status;
        b.setAttribute("aria-pressed", String(open === t.id));
        b.addEventListener("click", () => {
          open = open === t.id ? null : t.id;
          shown = "";
          void refresh().then(() => {
            // On a phone the task is below the list.
            if (open && innerWidth < 900) $("task").scrollIntoView();
          });
        });
        return make("li", {}, b);
      });
      return make("section", {}, make("h2", { textContent: title }), make("ul", {}, ...rows));
    });
    $("list").replaceChildren(...groups);
    if (!state.tasks.length) $("list").textContent = "No tasks yet. Write the first one above.";
    const waiting = state.tasks.filter((t) => t.status === "review").length;
    document.title = waiting ? `(${waiting}) Task board` : "Task board";
  }

  const TOOLS = {
    read: "Read",
    edit: "Changed",
    write: "Wrote",
    shell: "Ran",
    bash: "Ran",
    grep: "Searched",
  };
  function step(s) {
    if (s.kind === "asked") return make("p", { className: "asked", textContent: s.text });
    if (s.kind === "says") return make("p", { textContent: s.text });
    if (s.kind === "error") return make("p", { className: "bad", textContent: s.text });
    const head = make("summary", {}, `${TOOLS[s.tool] ?? s.tool} `, make("code", { textContent: s.about }));
    if (s.failed) head.append(make("span", { className: "bad", textContent: " failed" }));
    return make("details", {}, head, make("pre", { textContent: s.output || "No output." }));
  }
  function changes(diff) {
    const pre = make("pre", { className: "diff" });
    for (const l of diff.split("\n")) {
      const kind = /^(\+\+\+|---|diff|index|new file|deleted file)/.test(l)
        ? "file"
        : l[0] === "+"
          ? "plus"
          : l[0] === "-"
            ? "minus"
            : "";
      pre.append(make("span", { className: kind, textContent: `${l}\n` }));
    }
    return pre;
  }

  async function drawTask() {
    const t = state.tasks.find((x) => x.id === open);
    $("task").hidden = !t;
    if (!t) return;
    const full = await ask("GET", `task/${t.id}`);
    const now = JSON.stringify([t.status, t.note, full]);
    if (now === shown || open !== t.id) return;
    const typed = $("more")?.value ?? "";
    const unfolded = [...$("steps").children].map((d) => d.open === true);
    shown = now;
    $("task-text").textContent = full.turns[0];
    $("task-note").textContent = t.note || `${WORDS[t.status]}.`;
    $("task-note").className = t.status === "failed" ? "bad" : "";
    $("steps").replaceChildren(...full.steps.map(step));
    [...$("steps").children].forEach((d, i) => unfolded[i] && (d.open = true));
    $("changes").replaceChildren(
      ...(full.diff ? [make("h3", { textContent: "What it changed" }), changes(full.diff)] : []),
    );

    const says = make("p", { className: "says", role: "status" });
    const act = (label, what, className = "") => {
      const b = make("button", { type: "button", textContent: label, className });
      b.addEventListener(
        "click",
        press(b, says, () => ask("POST", `${what}/${t.id}`, {})),
      );
      return b;
    };
    const actions = make("div", { className: "actions" });
    if (t.status === "working" || t.status === "waiting") actions.append(act("Stop it", "stop"));
    const atRest = ["review", "failed", "stopped"].includes(t.status);
    if (atRest && full.diff) actions.append(act("Accept the changes", "accept", "main"));
    if (full.diff) {
      const b = make("button", { type: "button", textContent: "Download as a patch" });
      b.addEventListener(
        "click",
        press(b, says, async () => {
          const { patch } = await ask("GET", `patch/${t.id}`);
          const href = URL.createObjectURL(new Blob([patch], { type: "text/plain" }));
          make("a", { href, download: `${t.repo}-task-${t.id}.patch` }).click();
          setTimeout(() => URL.revokeObjectURL(href), 10_000);
        }),
      );
      actions.append(b);
    }
    if (atRest) {
      let sure = false;
      const b = make("button", { type: "button", textContent: "Throw away" });
      const go = press(b, says, () => ask("POST", `discard/${t.id}`, {}));
      b.addEventListener("click", () => {
        if (sure) return void go();
        sure = true;
        b.textContent = "Yes, throw its work away";
      });
      actions.append(b);
    }
    $("actions").replaceChildren(actions, says);
    if (atRest) {
      const more = make("textarea", { id: "more", rows: 2, value: typed, maxLength: 8000 });
      const b = make("button", { type: "submit", textContent: "Ask for more" });
      const f = make(
        "form",
        {},
        make("label", { htmlFor: "more", textContent: "Something to change?" }),
        more,
        b,
      );
      f.addEventListener(
        "submit",
        press(b, says, async () => {
          await ask("POST", `again/${t.id}`, { text: more.value });
          more.value = "";
        }),
      );
      $("actions").append(f);
    }
  }

  async function refresh() {
    try {
      state = await ask("GET", "state");
      $("trouble").textContent = "";
    } catch (err) {
      $("trouble").textContent = err.message;
      return;
    }
    $("key").hidden = state.ready;
    $("repo").hidden = !state.ready;
    $("new").hidden = !state.ready || !state.repos.length;
    options(
      $("t-repo"),
      state.repos.map((r) => ({ id: r, name: r })),
    );
    const first = !$("t-model").value;
    options($("t-model"), state.models);
    if (first) $("t-model").value = state.firstModel;
    $("repo").open ||= state.ready && !state.repos.length;
    drawList();
    await drawTask().catch((err) => ($("trouble").textContent = err.message));
  }

  form("key-form", async () => {
    await ask("POST", "key", { key: $("k").value });
    $("k").value = "";
  });
  form("repo-form", async () => {
    const v = $("r").value.trim();
    const { name } = await ask("POST", "repos", /[/:@]/.test(v) ? { url: v } : { name: v });
    $("r").value = "";
    $("repo").open = false;
    await refresh();
    $("t-repo").value = name;
  });
  form("new", async () => {
    await ask("POST", "tasks", { repo: $("t-repo").value, model: $("t-model").value, text: $("t").value });
    $("t").value = "";
  });
  const loop = () => refresh().finally(() => setTimeout(loop, document.hidden ? 10_000 : 2_000));
  void loop();
}

const CSS = `
:root { --bg: #000; --ink: #f3f2ee; --soft: #a3a19a; --line: #2b2a27; --field: #11110f; --bad: #ff7a66; --good: #6fe3a1; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 450 1rem/1.55 system-ui, sans-serif; }
main { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 3rem; padding: 2rem clamp(1rem, 4vw, 4rem) 5rem; }
main > div { display: grid; gap: 2rem; align-content: start; }
h1, h2, h3 { font-weight: 500; letter-spacing: -0.03em; line-height: 1.15; margin: 0; }
h1 { font-size: 2.25rem; }
h2 { font-size: 1.25rem; margin-bottom: 0.6rem; }
p { margin: 0; max-width: 68ch; overflow-wrap: anywhere; white-space: pre-wrap; }
form, details form, #task, #actions, #changes, #steps { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; justify-items: start; }
#task { gap: 1.5rem; }
#steps > *, #changes > * { max-width: 100%; }
#task-text { font-size: 1.5rem; max-width: 40ch; overflow-wrap: anywhere; margin-bottom: 0.5rem; }
label { color: var(--soft); }
input, textarea, select, button { font: inherit; color: inherit; }
input, textarea, select { width: 100%; background: var(--field); border: 1px solid var(--line); border-radius: 0.4rem; padding: 0.65rem 0.8rem; }
textarea { resize: vertical; }
button { cursor: pointer; background: none; border: 1px solid var(--soft); border-radius: 99px; padding: 0.5rem 1.1rem; font-weight: 560; }
button.main, form > button { background: var(--ink); color: #000; border-color: var(--ink); }
button:disabled { opacity: 0.5; cursor: default; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
ul { list-style: none; margin: 0; padding: 0; }
#list { display: grid; gap: 2rem; color: var(--soft); }
#list h2 { color: var(--ink); }
.row { display: grid; gap: 0.15rem; width: 100%; text-align: left; border: 0; border-top: 1px solid var(--line); border-radius: 0; padding: 0.8rem 0; color: var(--ink); }
.row strong { font-weight: 560; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row span { color: var(--soft); }
.row[data-status="review"] span { color: var(--good); }
.row[data-status="failed"] span, .bad { color: var(--bad); }
.row[aria-pressed="true"] strong { text-decoration: underline; text-underline-offset: 0.3em; }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; width: 100%; }
.actions { display: flex; flex-wrap: wrap; gap: 0.6rem; }
#actions form { width: 100%; }
summary { cursor: pointer; overflow-wrap: anywhere; }
code, pre { font: 0.875rem/1.5 ui-monospace, Menlo, Consolas, monospace; }
pre { margin: 0.5rem 0 0; padding: 0.9rem; background: var(--field); border-radius: 0.4rem; overflow: auto; max-height: 28rem; }
.diff { max-height: none; width: 100%; }
.diff .plus { color: var(--good); }
.diff .minus { color: var(--bad); }
.diff .file { color: var(--soft); }
.asked { border-left: 2px solid var(--ink); padding-left: 0.9rem; }
.says { color: var(--bad); }
.says:empty, #trouble:empty { display: none; }
#trouble { grid-column: 1 / -1; color: var(--bad); }
@media (max-width: 56rem) { main { grid-template-columns: minmax(0, 1fr); gap: 2rem; } }
`;

const page = (nonce) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Task board</title>
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
<main>
  <p id="trouble" role="alert"></p>
  <div>
    <h1>Task board</h1>
    <section id="key" hidden>
      <form id="key-form" autocomplete="off">
        <label for="k">Your Noderune key. Make one at noderune.com/ai, with a daily limit you are fine with.</label>
        <input id="k" type="password" autocomplete="off" spellcheck="false" placeholder="ndr_…">
        <button type="submit">Save the key</button>
        <p class="says" role="status"></p>
      </form>
    </section>
    <form id="new" hidden>
      <label for="t">What should be done?</label>
      <textarea id="t" rows="4" maxlength="8000"></textarea>
      <div class="two">
        <div><label for="t-repo">Project</label><select id="t-repo"></select></div>
        <div><label for="t-model">Model</label><select id="t-model"></select></div>
      </div>
      <button type="submit">Add the task</button>
      <p class="says" role="status"></p>
    </form>
    <details id="repo" hidden>
      <summary>Add a project</summary>
      <form id="repo-form" autocomplete="off">
        <label for="r">A git address, or a name to start an empty one</label>
        <input id="r" type="text" spellcheck="false" placeholder="https://github.com/you/project">
        <button type="submit">Add it</button>
        <p class="says" role="status"></p>
      </form>
    </details>
    <div id="list"></div>
  </div>
  <div id="task" hidden>
    <div>
      <h1 id="task-text"></h1>
      <p id="task-note"></p>
    </div>
    <div id="actions"></div>
    <div id="changes"></div>
    <div><h3>What it did</h3></div>
    <div id="steps"></div>
  </div>
</main>
<script nonce="${nonce}">(${client})();</script>
</body>
</html>`;
