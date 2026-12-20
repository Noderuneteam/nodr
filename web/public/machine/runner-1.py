"""
Noderune job page: upload files, start the work, take the result. It runs on the rented machine and
listens there only. Noderune's servers never see the files. Python standard library, no packages.

  python runner.py transcribe|finetune|script <folder> <port>
"""

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

KIND = sys.argv[1] if len(sys.argv) > 1 else ""
NAME = re.compile(r"^[^/\\\x00-\x1f]{1,150}$")
PIECE = 32 * 1024 * 1024

TRANSCRIBE = r'''
import os, sys
from pathlib import Path
# The speech engine looks for the NVIDIA libraries that came with PyTorch.
import ctypes, glob, site
for root in site.getsitepackages():
    for lib in sorted(glob.glob(root + "/nvidia/cudnn/lib/*.so*") + glob.glob(root + "/nvidia/cublas/lib/*.so*") + glob.glob(root + "/nvidia/cu*/lib/lib*.so*")):
        try: ctypes.CDLL(lib, mode=ctypes.RTLD_GLOBAL)
        except OSError: pass
from faster_whisper import WhisperModel
from huggingface_hub import snapshot_download

def stamp(t):
    ms = round(t * 1000)
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"

task = "translate" if os.environ["OPTION_TRANSLATE"] == "yes" else "transcribe"
language = os.environ["OPTION_LANGUAGE"] or None
print("Loading the speech model", flush=True)
# Downloaded while the machine was set up, so nothing is fetched here.
path = snapshot_download("Systran/faster-whisper-large-v3", revision="edaa852ec7e145841d8ffdb056a99866b5f0a478", local_files_only=True)
model = WhisperModel(path, device="cuda", compute_type="float16")
out = Path(os.environ["RESULTS"])
files = sorted(p for p in Path(".").iterdir() if p.is_file())
failed = 0
for f in files:
    print(f"\n{f.name}", flush=True)
    try:
        segments, info = model.transcribe(str(f), task=task, language=language, vad_filter=True)
        print(f"Language: {info.language}, length: {info.duration / 60:.1f} minutes", flush=True)
        with open(out / (f.name + ".txt"), "w") as text, open(out / (f.name + ".srt"), "w") as subs:
            for n, s in enumerate(segments, 1):
                line = s.text.strip()
                text.write(line + "\n")
                subs.write(f"{n}\n{stamp(s.start)} --> {stamp(s.end)}\n{line}\n\n")
                print(f"[{stamp(s.start)[:8]}] {line}", flush=True)
    except Exception as e:
        failed += 1
        print(f"Could not read this file: {e}", flush=True)
sys.exit(1 if failed == len(files) else 0)
'''

FINETUNE = r'''
import json, os, sys
from pathlib import Path
# Everything is on the machine already. Otherwise the library asks its server at every step, and gets blocked for it.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["USE_HUB_KERNELS"] = "NO"
rows = []
for f in sorted(Path(".").iterdir()):
    if not f.is_file(): continue
    for n, line in enumerate(f.read_text(encoding="utf-8-sig").splitlines(), 1):
        if not line.strip(): continue
        try:
            r = json.loads(line)
            if "messages" in r:
                m = [{"role": str(x["role"]), "content": str(x["content"])} for x in r["messages"]]
            else:
                m = [{"role": "user", "content": str(r["prompt"])}, {"role": "assistant", "content": str(r["answer"])}]
            if not any(x["role"] == "assistant" for x in m): raise ValueError("no answer in it")
        except Exception as e:
            sys.exit(f"{f.name}, line {n}: {type(e).__name__} {e}\nEvery line must look like {{\"prompt\": \"...\", \"answer\": \"...\"}}")
        rows.append({"messages": m})
if len(rows) < 10: sys.exit(f"{len(rows)} examples found. Training needs at least 10, and a few hundred for a visible change.")
print(f"{len(rows)} examples", flush=True)

import torch
from datasets import Dataset
from peft import LoraConfig
from transformers import AutoModelForCausalLM, AutoTokenizer
from trl import SFTConfig, SFTTrainer

name = "Qwen/Qwen3-4B"
out = Path(os.environ["RESULTS"])
tok = AutoTokenizer.from_pretrained(name)
print("Loading the base model", flush=True)
model = AutoModelForCausalLM.from_pretrained(name, dtype=torch.bfloat16, device_map={"": 0})

asks = []
for r in rows[:: max(1, len(rows) // 3)][:3]:
    last = max(i for i, x in enumerate(r["messages"]) if x["role"] == "assistant")
    asks.append(r["messages"][:last])

def answers(m):
    m.eval()
    res = []
    for a in asks:
        text = tok.apply_chat_template(a, tokenize=False, add_generation_prompt=True, enable_thinking=False)
        ids = tok(text, return_tensors="pt").to("cuda")
        with torch.no_grad(): o = m.generate(**ids, max_new_tokens=200, do_sample=False)
        res.append(tok.decode(o[0][ids["input_ids"].shape[1]:], skip_special_tokens=True).strip())
    return res

before = answers(model)
trainer = SFTTrainer(
    model=model,
    processing_class=tok,
    train_dataset=Dataset.from_list(rows),
    peft_config=LoraConfig(r=16, lora_alpha=32, lora_dropout=0.0, target_modules="all-linear", task_type="CAUSAL_LM"),
    args=SFTConfig(
        output_dir="/tmp/noderune-training", num_train_epochs=float(os.environ["OPTION_ROUNDS"]),
        per_device_train_batch_size=2, gradient_accumulation_steps=4, learning_rate=2e-4, bf16=True,
        gradient_checkpointing=True, logging_steps=5, save_strategy="no", report_to="none", max_length=2048,
    ),
)
print("Training", flush=True)
trainer.train()
after = answers(trainer.model)
trainer.save_model(str(out / "adapter"))
tok.save_pretrained(str(out / "adapter"))
with open(out / "before-and-after.txt", "w") as f:
    for a, b, c in zip(asks, before, after):
        f.write(f"QUESTION\n{a[-1]['content']}\n\nBEFORE\n{b}\n\nAFTER\n{c}\n\n{'-' * 60}\n\n")
print((out / "before-and-after.txt").read_text(), flush=True)
print("Done. The folder adapter is a LoRA for Qwen/Qwen3-4B.", flush=True)
'''

PAGES = {
    "transcribe": {
        "title": "Speech to text",
        "about": "Add audio or video files. You get the text and subtitles of each one.",
        "start": "Transcribe",
        "options": [
            {"id": "LANGUAGE", "label": "Language spoken", "values": [["", "Find out by itself"], ["en", "English"], ["zh", "Chinese"], ["es", "Spanish"], ["id", "Indonesian"], ["ja", "Japanese"], ["ko", "Korean"], ["de", "German"], ["fr", "French"], ["pt", "Portuguese"], ["ru", "Russian"], ["ar", "Arabic"], ["hi", "Hindi"], ["vi", "Vietnamese"], ["tr", "Turkish"]]},
            {"id": "TRANSLATE", "label": "Write it in", "values": [["no", "The same language"], ["yes", "English"]]},
        ],
    },
    "finetune": {
        "title": "Train a model on your examples",
        "about": 'Add a .jsonl file with one example per line: {"prompt": "...", "answer": "..."}. You get a LoRA for Qwen3 4B and its answers before and after.',
        "start": "Train",
        "options": [{"id": "ROUNDS", "label": "Times through your examples", "values": [["1", "1"], ["2", "2"], ["3", "3"], ["5", "5"]], "first": "3"}],
    },
    "script": {
        "title": "Run a script",
        "about": "Add a Python script and the files it needs. What it writes to the folder results is yours to download.",
        "start": "Run",
        "options": [{"id": "MAIN", "label": "Script to start", "values": [], "from": ".py"}],
    },
}


class Jobs:
    """One job at a time. Everything about a job is in its own folder, so it survives a restart."""

    def __init__(self, base):
        self.base = Path(base)
        self.new = self.base / "new"
        self.new.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.process = None
        for d in self.folders():
            if self.read(d)["status"] == "running":
                self.write(d, status="interrupted", ended=time.time())

    def folders(self):
        return sorted((d for d in self.base.iterdir() if re.fullmatch(r"\d{4}", d.name)), reverse=True)

    def read(self, d):
        return json.loads((d / "job.json").read_text())

    def write(self, d, **change):
        info = {**(self.read(d) if (d / "job.json").exists() else {}), **change}
        part = d / "job.part"
        part.write_text(json.dumps(info))
        part.replace(d / "job.json")

    def files(self, d):
        if not d.exists():
            return []
        found = sorted(p for p in d.rglob("*") if p.is_file() and not p.is_symlink())
        return [{"name": p.relative_to(d).as_posix(), "size": p.stat().st_size} for p in found[:500]]

    def state(self):
        done = [{"id": d.name, **self.read(d), "results": self.files(d / "results")} for d in self.folders()[:30]]
        return {"kind": KIND, **PAGES[KIND], "files": [f for f in self.files(self.new) if not f["name"].endswith(".part")], "jobs": done}

    def start(self, options):
        page = PAGES[KIND]
        with self.lock:
            if self.process is not None:
                return "A job is already running."
            names = [f["name"] for f in self.files(self.new)]
            if not names:
                return "Add a file first."
            env = {}
            for o in page["options"]:
                v = str(options.get(o["id"], ""))
                allowed = [n for n in names if n.endswith(o["from"])] if "from" in o else [x[0] for x in o["values"]]
                if v not in allowed:
                    return f"Choose: {o['label']}."
                env["OPTION_" + o["id"]] = v
            number = int(self.folders()[0].name) + 1 if self.folders() else 1
            d = self.base / f"{number:04}"
            d.mkdir()
            shutil.move(str(self.new), d / "files")
            self.new.mkdir()
            # A script writes to "results" beside itself. For every kind that is the folder shown on the page.
            (d / "results").mkdir()
            if KIND == "script":
                inside = d / "files" / "results"
                if not inside.exists():
                    inside.symlink_to(d / "results")
                cmd = [sys.executable, "-u", env["OPTION_MAIN"]]
            else:
                tool = d / "tool.py"
                tool.write_text(TRANSCRIBE if KIND == "transcribe" else FINETUNE)
                cmd = [sys.executable, "-u", str(tool)]
            self.write(d, name=names[0] if len(names) == 1 else f"{len(names)} files", status="running", started=time.time(), ended=None)
            log = open(d / "log.txt", "wb")
            env = {**os.environ, **env, "RESULTS": str(d / "results")}
            for secret in ("NODERUNE_TOKEN",):
                env.pop(secret, None)
            self.process = subprocess.Popen(cmd, cwd=d / "files", env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
            self.stopped = False
            threading.Thread(target=self.wait, args=(d, log, self.process), daemon=True).start()
            return None

    def wait(self, d, log, process):
        code = process.wait()
        log.close()
        with self.lock:
            self.process = None
            self.write(d, status="stopped" if self.stopped else "done" if code == 0 else "failed", ended=time.time())

    def stop(self):
        with self.lock:
            if self.process is not None:
                self.stopped = True
                os.killpg(self.process.pid, signal.SIGKILL)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    jobs = None

    def log_message(self, *args):
        pass

    def send(self, status, body, kind="application/json", headers=None):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def folder(self, number):
        d = self.jobs.base / number
        return d if re.fullmatch(r"\d{4}", number) and (d / "job.json").exists() else None

    def do_GET(self):
        url = urlparse(self.path)
        parts = [unquote(p) for p in url.path.strip("/").split("/")]
        if url.path == "/":
            return self.send(200, PAGE.encode(), "text/html; charset=utf-8", {"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})
        if url.path == "/api/state":
            return self.send(200, self.jobs.state())
        if len(parts) >= 4 and parts[:2] == ["api", "jobs"]:
            d = self.folder(parts[2])
            if d and parts[3] == "log":
                at = int(parse_qs(url.query).get("at", ["0"])[0] or 0)
                with open(d / "log.txt", "rb") as f:
                    size = f.seek(0, 2)
                    # A very long log is shown from its last part on.
                    f.seek(max(0, at, size - 200_000))
                    data = f.read()
                return self.send(200, {"text": data.decode("utf-8", "replace"), "at": size})
            if d and parts[3] == "all.zip":
                return self.zip(d)
            if d and parts[3] == "results" and len(parts) > 4:
                base = (d / "results").resolve()
                path = (base / "/".join(parts[4:])).resolve()
                if path.is_relative_to(base) and path.is_file():
                    return self.file(path)
        self.send(404, {"error": "Not found."})

    def file(self, path):
        size = path.stat().st_size
        self.send_response(200)
        # Always a download: a result must never run as a page of this site.
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(path.name))
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with open(path, "rb") as f:
            shutil.copyfileobj(f, self.wfile, 1024 * 1024)

    def zip(self, d):
        self.send_response(200)
        self.send_header("Content-Type", "application/zip")
        self.send_header("Content-Disposition", f'attachment; filename="results-{d.name}.zip"')
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        with zipfile.ZipFile(Stream(self.wfile), "w", zipfile.ZIP_STORED) as z:
            for f in self.jobs.files(d / "results"):
                z.write(d / "results" / f["name"], f["name"])

    def do_PUT(self):
        """One piece of a file. Pieces come in order, so an upload that broke goes on where it was."""
        url = urlparse(self.path)
        name = unquote(url.path.removeprefix("/api/files/"))
        q = parse_qs(url.query)
        length = int(self.headers.get("Content-Length") or 0)
        if not url.path.startswith("/api/files/") or not NAME.match(name) or name.startswith(".") or name.endswith(".part") or length > PIECE:
            self.close_connection = True
            return self.send(400, {"error": "This file name or piece is not possible."})
        part = self.jobs.new / (name + ".part")
        at = int(q.get("at", ["0"])[0])
        have = part.stat().st_size if part.exists() else 0
        if at != 0 and at != have:
            self.rfile.read(length)
            return self.send(409, {"at": have})
        with open(part, "wb" if at == 0 else "ab") as f:
            left = length
            while left:
                data = self.rfile.read(min(left, 1024 * 1024))
                if not data:
                    break
                f.write(data)
                left -= len(data)
        if left:
            self.close_connection = True
            return
        if q.get("last") == ["1"]:
            part.replace(self.jobs.new / name)
        self.send(200, {"at": at + length})

    def do_DELETE(self):
        name = unquote(urlparse(self.path).path.removeprefix("/api/files/"))
        if NAME.match(name) and not name.startswith("."):
            (self.jobs.new / name).unlink(missing_ok=True)
        self.send(200, {})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > 10_000:
            self.close_connection = True
            return self.send(400, {"error": "Too long."})
        body = self.rfile.read(length)
        if self.path == "/api/start":
            try:
                options = json.loads(body or b"{}")
            except ValueError:
                options = None
            if not isinstance(options, dict):
                return self.send(400, {"error": "Not understood."})
            error = self.jobs.start(options)
            return self.send(409 if error else 200, {"error": error})
        if self.path == "/api/stop":
            self.jobs.stop()
            return self.send(200, {})
        self.send(404, {"error": "Not found."})


class Stream:
    """Lets zipfile write to a connection, which cannot seek."""

    def __init__(self, out):
        self.out = out
        self.at = 0

    def write(self, data):
        self.out.write(data)
        self.at += len(data)
        return len(data)

    def tell(self):
        return self.at

    def seekable(self):
        return False

    def flush(self):
        self.out.flush()


PAGE = r"""<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Noderune job</title>
<style>
:root { color-scheme: dark; --ink: #f3f2ee; --soft: #a3a19a; --line: #2b2a28; }
* { box-sizing: border-box; }
body { margin: 0; background: #000; color: var(--ink); font: 16px/1.55 "Schibsted Grotesk", system-ui, sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 40px 20px 96px; }
h1 { font-size: 34px; line-height: 1.15; letter-spacing: -0.02em; margin: 0 0 8px; font-weight: 600; text-wrap: balance; }
h2 { font-size: 20px; margin: 48px 0 12px; font-weight: 600; }
p { margin: 0 0 16px; max-width: 62ch; }
.soft { color: var(--soft); }
button, select, .drop { font: inherit; color: inherit; border-radius: 10px; }
button { background: var(--ink); color: #000; border: 1px solid var(--ink); padding: 12px 22px; min-height: 48px; font-weight: 600; cursor: pointer; }
button:disabled { opacity: 0.45; cursor: default; }
button.quiet { background: none; color: var(--ink); border-color: var(--line); font-weight: 500; padding: 8px 14px; min-height: 40px; }
select { background: #000; border: 1px solid #56544f; padding: 11px 12px; min-height: 48px; width: 100%; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 3px; }
.drop { display: block; border: 1px dashed #56544f; padding: 36px 20px; text-align: center; cursor: pointer; margin: 28px 0 16px; }
.drop.over { border-color: var(--ink); background: #0d0d0c; }
.drop input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.drop:focus-within { outline: 2px solid var(--ink); outline-offset: 3px; }
ul { list-style: none; margin: 0; padding: 0; }
li.row { display: flex; gap: 16px; align-items: center; justify-content: space-between; border-top: 1px solid var(--line); padding: 10px 0; min-height: 56px; }
li.row:last-child { border-bottom: 1px solid var(--line); }
.row span:first-child { overflow-wrap: anywhere; min-width: 0; }
.row .end { display: flex; gap: 12px; align-items: center; flex: none; }
.options { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin: 24px 0; }
label.opt { display: block; font-size: 15px; }
label.opt select { margin-top: 6px; }
pre { font: 13px/1.6 "Martian Mono", ui-monospace, monospace; background: #0a0a09; border: 1px solid var(--line); border-radius: 10px; padding: 16px; max-height: 360px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 16px 0; }
a { color: inherit; text-underline-offset: 3px; }
#say { min-height: 26px; margin: 16px 0 0; }
</style>
<main>
  <h1 id="title"></h1>
  <p id="about" class="soft"></p>
  <label class="drop" id="drop"><input type="file" id="pick" multiple>Drop files here or choose them</label>
  <ul id="files"></ul>
  <div class="options" id="options"></div>
  <button id="start"></button>
  <p id="say" role="status"></p>
  <section id="jobs"></section>
  <p class="soft" style="margin-top:48px">Your files go straight to the machine you rent. Without a kept disk they are gone when it stops, so download what you need.</p>
</main>
<script>
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; };
const size = (n) => n < 1e3 ? n + " B" : n < 1e6 ? (n / 1e3).toFixed(0) + " KB" : n < 1e9 ? (n / 1e6).toFixed(1) + " MB" : (n / 1e9).toFixed(2) + " GB";
const say = (t) => { $("say").textContent = t || ""; };
const enc = (name) => name.split("/").map(encodeURIComponent).join("/");
const STATUS = { running: "Running", done: "Finished", failed: "Failed, see the output", stopped: "Stopped", interrupted: "Cut off by a restart" };
const PIECE = 16 * 1024 * 1024;
let state = null, uploading = 0, shown = {}, built = false, timer;

async function call(method, path, body) {
  const r = await fetch(path, { method, body });
  if (!r.ok && r.status !== 409) throw new Error("The machine did not answer. Try again.");
  return [r.status, await r.json()];
}

async function upload(file) {
  const row = el("li", null, "row"), end = el("span", "0%", "soft");
  row.append(el("span", file.name), end);
  $("files").append(row);
  uploading++;
  draw();
  try {
    let at = 0, tries = 0;
    do {
      const piece = file.slice(at, at + PIECE), last = at + piece.size >= file.size ? 1 : 0;
      try {
        const [status, r] = await call("PUT", `/api/files/${encodeURIComponent(file.name)}?at=${at}&last=${last}`, piece);
        at = r.at;
        tries = 0;
        if (status === 200 && last) break;
      } catch (e) {
        if (++tries > 4) throw e;
        await new Promise((ok) => setTimeout(ok, 1500 * tries));
      }
      end.textContent = Math.floor(100 * at / file.size) + "%";
    } while (at < file.size || file.size === 0);
  } catch {
    say(`${file.name} was not uploaded. Try again.`);
  }
  row.remove();
  uploading--;
  await load();
}
async function add(list) {
  say("");
  for (const f of list) await upload(f);
}

function options() {
  for (const o of state.options) {
    let s = $("o-" + o.id);
    if (!s) {
      const label = el("label", o.label, "opt");
      s = el("select");
      s.id = "o-" + o.id;
      label.append(s);
      $("options").append(label);
      for (const [v, t] of o.values) s.append(new Option(t, v));
      if (o.first) s.value = o.first;
    }
    if (o.from) {
      const names = state.files.map((f) => f.name).filter((n) => n.endsWith(o.from));
      if ([...s.options].map((x) => x.value).join("\n") !== names.join("\n")) s.replaceChildren(...names.map((n) => new Option(n, n)));
    }
  }
}

function draw() {
  const running = state.jobs.some((j) => j.status === "running");
  $("start").disabled = running || uploading > 0 || state.files.length === 0;
  $("start").textContent = running ? "Working" : state.start;
}

function files() {
  const rows = state.files.map((f) => {
    const row = el("li", null, "row"), end = el("span", null, "end"), x = el("button", "Remove", "quiet");
    x.onclick = async () => { await call("DELETE", "/api/files/" + encodeURIComponent(f.name)); await load(); };
    end.append(el("span", size(f.size), "soft"), x);
    row.append(el("span", f.name), end);
    return row;
  });
  if (!uploading) $("files").replaceChildren(...rows);
}

async function jobs() {
  const box = $("jobs");
  for (const j of [...state.jobs].reverse()) {
    let s = shown[j.id];
    if (!s) {
      s = shown[j.id] = { box: el("div"), head: el("h2"), note: el("p", null, "soft"), log: el("pre"), list: el("ul"), act: el("p"), at: 0, key: "" };
      s.log.tabIndex = 0;
      s.box.append(s.head, s.note, s.log, s.list, s.act);
      box.prepend(s.box);
    }
    const took = Math.max(0, Math.round((j.ended || Date.now() / 1000) - j.started));
    s.head.textContent = j.name;
    s.note.textContent = `${STATUS[j.status]}. ${Math.floor(took / 60)} min ${took % 60} s.`;
    if (!s.done) {
      const [, l] = await call("GET", `/api/jobs/${j.id}/log?at=${s.at}`);
      const low = s.log.scrollHeight - s.log.scrollTop - s.log.clientHeight < 40;
      s.log.append(l.text);
      s.at = l.at;
      s.log.hidden = !s.log.textContent;
      if (low) s.log.scrollTop = s.log.scrollHeight;
    }
    s.done = j.status !== "running";
    const key = j.status + JSON.stringify(j.results);
    if (key === s.key) continue;
    s.key = key;
    s.list.replaceChildren(...j.results.map((f) => {
      const row = el("li", null, "row"), a = el("a", f.name);
      a.href = `/api/jobs/${j.id}/results/${enc(f.name)}`;
      const name = el("span");
      name.append(a);
      row.append(name, el("span", size(f.size), "soft"));
      return row;
    }));
    s.act.replaceChildren();
    if (j.status === "running") {
      const b = el("button", "Stop this job", "quiet");
      b.onclick = async () => { b.disabled = true; await call("POST", "/api/stop"); await load(); };
      s.act.append(b);
    } else if (j.results.length > 1) {
      const a = el("a", "Download everything");
      a.href = `/api/jobs/${j.id}/all.zip`;
      s.act.append(a);
      s.act.style.marginTop = "16px";
    }
  }
}

async function load() {
  clearTimeout(timer);
  try {
    [, state] = await call("GET", "/api/state");
    if (!built) {
      built = true;
      document.title = state.title;
      $("title").textContent = state.title;
      $("about").textContent = state.about;
    }
    options();
    files();
    draw();
    await jobs();
  } catch (e) {
    say(e.message);
  }
  clearTimeout(timer);
  timer = setTimeout(load, state?.jobs.some((j) => j.status === "running") ? 1500 : 6000);
}

$("pick").onchange = async (e) => { const list = [...e.target.files]; e.target.value = ""; await add(list); };
for (const t of ["dragover", "dragleave", "drop"]) $("drop").addEventListener(t, (e) => { e.preventDefault(); $("drop").classList.toggle("over", t === "dragover"); });
$("drop").addEventListener("drop", (e) => add([...e.dataTransfer.files]));
$("start").onclick = async () => {
  $("start").disabled = true;
  say("");
  try {
    const picked = Object.fromEntries(state.options.map((o) => [o.id, $("o-" + o.id).value]));
    const [, r] = await call("POST", "/api/start", JSON.stringify(picked));
    say(r.error);
  } catch (e) { say(e.message); }
  await load();
};
load();
</script>
</html>
"""

if __name__ == "__main__":
    if KIND not in PAGES or len(sys.argv) != 4:
        sys.exit("usage: runner.py transcribe|finetune|script <folder> <port>")
    Handler.jobs = Jobs(sys.argv[2])
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[3])), Handler).serve_forever()
