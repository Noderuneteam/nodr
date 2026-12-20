import { judge, noAnswer, plan } from "./logic.js";

const API = "https://noderune.com/api/v1/";
const TIMEOUT_MS = 15_000;
const SITE_FOR_MS = 5 * 60_000;

async function ask(path, body) {
  const res = await fetch(API + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    credentials: "omit",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, body: await res.json() };
}

const sites = new Map();
async function checkSite(host) {
  const known = sites.get(host);
  if (known && known.until > Date.now()) return known.findings;
  let findings;
  try {
    const r = await ask("check/domain", { url: host });
    // A name on your own network, such as localhost, is on no list.
    if (r.status === 400) findings = [];
    else if (r.status === 200) findings = r.body.findings;
    else return [noAnswer("site")];
  } catch {
    return [noAnswer("site")];
  }
  if (sites.size > 500) sites.clear();
  sites.set(host, { findings, until: Date.now() + SITE_FOR_MS });
  return findings;
}

async function checkCall({ path, body }) {
  const what = path === "check/tx" ? "transaction" : "signature";
  try {
    const r = await ask(path, body);
    return r.status === 200 ? r.body.findings : [noAnswer(what)];
  } catch {
    return [noAnswer(what)];
  }
}

// ---- The warning window ----

const open = new Map();
let line = Promise.resolve();

/** Shows one warning at a time. Resolves to true only when the person chose to go on. */
function warn(data) {
  const turn = line.then(
    () =>
      new Promise((resolve) => {
        const id = crypto.randomUUID();
        open.set(id, { data, resolve, window: null });
        chrome.windows
          .create({ url: `warn.html#${id}`, type: "popup", width: 480, height: 680, focused: true })
          .then(
            (w) => {
              const mine = open.get(id);
              if (mine) mine.window = w.id;
            },
            () => answer(id, false),
          );
      }),
  );
  line = turn.catch(() => {});
  return turn;
}
function answer(id, go) {
  const mine = open.get(id);
  if (!mine) return;
  open.delete(id);
  mine.resolve(go);
}
chrome.windows.onRemoved.addListener((closed) => {
  for (const [id, w] of open) if (w.window === closed) answer(id, false);
});

async function decide(request, sender) {
  const site = new URL(sender.origin && sender.origin !== "null" ? sender.origin : sender.url);
  const host = site.host || "an unnamed page";
  const todo = plan(request, host);
  if (!todo) return { go: true };
  const found = await Promise.all([
    site.hostname ? checkSite(site.hostname) : [],
    ...todo.calls.map(checkCall),
  ]);
  const { verdict, findings } = judge([...todo.findings, ...found.flat()]);
  if (verdict === "ALLOW") return { go: true };
  return { go: await warn({ host, asks: todo.asks, verdict, findings }) };
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  const fromWarning = sender.url?.startsWith(chrome.runtime.getURL("warn.html"));
  if (m.type === "ask" && !fromWarning) {
    decide(m.request, sender).then(reply, () => reply({ go: false }));
    return true;
  }
  if (!fromWarning) return;
  // "alive" does nothing by itself: the message keeps this worker awake while somebody reads the warning.
  if (m.type === "read") reply(open.get(m.id)?.data ?? null);
  if (m.type === "answer") answer(m.id, m.go === true);
});
