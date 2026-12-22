import { Fragment, useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { cents, dollars, when } from "../lib/money";
import { api, say, useAccount } from "../lib/session";
import Gate from "./Gate";

interface Key {
  id: string;
  name: string;
  hint: string;
  dailyLimitUsd: string;
  canRent: boolean;
  canUseDisks: boolean;
  usedTodayMicro: string;
  callsToday: number;
  lastUsedAt: string | null;
}
interface Desk {
  open: boolean;
  most: number;
  keys: Key[];
}

const ERRORS: Record<string, string> = {
  ai_api_closed: "The AI API is closed right now. Try again later.",
  too_many_keys: "You have as many keys as one account can have. Switch one off first.",
  invalid_request: "Give the key a name, and a limit between $0.01 and $1,000.",
};
const BASE = "https://noderune.com/api/ai/v1";

const EXAMPLE = (
  <>
    <p className="finding-word">laptop</p>
    <code className="codebox">ndr_…x7Qa</code>
    <dl className="expect">
      <dt>Used today</dt>
      <dd>$0.13 of $1.00</dd>
      <dt>Answers today</dt>
      <dd>42</dd>
    </dl>
  </>
);

/** Something to take along, with its own button. */
function Copyable({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [text]);
  return (
    <>
      <code className="codebox" translate="no">
        {text}
      </code>
      <button
        type="button"
        className="button"
        onClick={() =>
          void navigator.clipboard.writeText(text).then(
            () => setCopied(true),
            () => {},
          )
        }
      >
        <span aria-live="polite">{copied ? "Copied" : label}</span>
      </button>
    </>
  );
}

const SITE = "https://noderune.com/api";
const TOOLS = { claude: "Claude Code", codex: "Codex", other: "Something else" } as const;

/** The key already filled in, so that connecting an agent is one paste. */
function Connect({ secret, canRent }: { secret: string; canRent: boolean }) {
  const [tool, setTool] = useState<keyof typeof TOOLS>("claude");
  const servers = [...(canRent ? ["gpu"] : []), "check"];
  const claude = servers
    .map(
      (s) =>
        `claude mcp add --transport http noderune-${s} ${SITE}/${s}/mcp --header "Authorization: Bearer ${secret}"`,
    )
    .join("\n");
  const codex = servers
    .map(
      (s) =>
        `[mcp_servers.noderune-${s}]\nurl = "${SITE}/${s}/mcp"\nhttp_headers = { Authorization = "Bearer ${secret}" }`,
    )
    .join("\n\n");
  return (
    <>
      <h3>Connect your agent</h3>
      <div className="switch" role="group" aria-label="What do you use">
        {(Object.keys(TOOLS) as (keyof typeof TOOLS)[]).map((t) => (
          <button type="button" key={t} aria-pressed={tool === t} onClick={() => setTool(t)}>
            {TOOLS[t]}
          </button>
        ))}
      </div>
      {tool === "claude" && (
        <>
          <p>Paste this into your terminal. The key is already in it.</p>
          <Copyable text={claude} label={servers.length > 1 ? "Copy both lines" : "Copy the line"} />
        </>
      )}
      {tool === "codex" && (
        <>
          <p>
            Add this to the file <code>~/.codex/config.toml</code>. The key is already in it.
          </p>
          <Copyable text={codex} label="Copy the lines" />
        </>
      )}
      {tool === "other" ? (
        <dl className="expect">
          <dt>Private AI</dt>
          <dd>
            <code translate="no">{BASE}</code>
          </dd>
          {servers.map((s) => (
            <Fragment key={s}>
              <dt>{s === "gpu" ? "Machines" : "Checks"}</dt>
              <dd>
                <code translate="no">{`${SITE}/${s}/mcp`}</code>
              </dd>
            </Fragment>
          ))}
        </dl>
      ) : (
        <p>
          Then ask it something like:{" "}
          {canRent
            ? "“Which GPU with 24 GB is the cheapest right now?”"
            : "“Is noderune.com safe to connect to?”"}
        </p>
      )}
    </>
  );
}

export default function ApiKeys() {
  const { address } = useAccount();
  return (
    <Gate
      why="Make a key for each tool, with a limit per day. Machines and answers are paid from your balance, checks are free."
      example={EXAMPLE}
    >
      <Keys key={address} />
    </Gate>
  );
}

function Keys() {
  const [desk, setDesk] = useState<Desk | null>(null);
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("1");
  const [canRent, setCanRent] = useState(false);
  const [canUseDisks, setCanUseDisks] = useState(false);
  const [made, setMade] = useState<{ name: string; key: string; canRent: boolean } | null>(null);
  const [sure, setSure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const alive = useRef(true);

  const read = useCallback(async () => {
    try {
      const d = await api<Desk>("ai/keys");
      if (alive.current) setDesk(d);
    } catch (err) {
      if (alive.current) setSays(say(err));
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => void (alive.current = false);
  }, [read]);

  const act = async (run: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setSays(null);
    try {
      await run();
      await read();
    } catch (err) {
      setSays(say(err, ERRORS));
    } finally {
      setBusy(false);
    }
  };
  const make = (e: SyntheticEvent) => {
    e.preventDefault();
    if (!name.trim()) return setSays("Give the key a name, so you can tell it apart later.");
    void act(async () => {
      const { key } = await api<{ key: string }>("ai/keys", {
        body: {
          name: name.trim(),
          dailyLimitUsd: limit.trim().replace(",", "."),
          canRent,
          canUseDisks: canRent && canUseDisks,
        },
      });
      setMade({ name: name.trim(), key, canRent });
      setName("");
      setCanRent(false);
      setCanUseDisks(false);
    });
  };
  const stop = (id: string) =>
    void act(async () => {
      await api(`ai/keys/${id}/revoke`, { body: {} });
      setSure(null);
    });

  if (!desk)
    return (
      <p className="bench-idle" role="status">
        {says ?? "Looking up your keys…"}
      </p>
    );
  return (
    <div className="bench">
      <form className="bench-in" onSubmit={make} noValidate>
        {!desk.open && <p className="status-note">The AI API is closed right now. Your keys are kept.</p>}
        <label htmlFor="k-n">What is the key for?</label>
        <input
          id="k-n"
          type="text"
          maxLength={40}
          value={name}
          autoComplete="off"
          placeholder="OpenCode on my laptop"
          onChange={(e) => setName(e.target.value)}
        />
        <label htmlFor="k-l">The most it may spend in a day, in dollars</label>
        <input
          id="k-l"
          type="text"
          inputMode="decimal"
          value={limit}
          autoComplete="off"
          onChange={(e) => setLimit(e.target.value)}
        />
        <p className="aside">A day ends at midnight UTC. Whoever has the key can spend this much.</p>
        <label className="tick">
          <input type="checkbox" checked={canRent} onChange={(e) => setCanRent(e.target.checked)} />
          <span>
            It may also rent machines
            <small>
              <a href="/docs/gpu-api">How an agent does that</a>
            </small>
          </span>
        </label>
        {canRent && (
          <label className="tick">
            <input type="checkbox" checked={canUseDisks} onChange={(e) => setCanUseDisks(e.target.checked)} />
            <span>
              It may also use my kept disks
              <small>Its machines can read, change and delete the files on them.</small>
            </span>
          </label>
        )}
        <button type="submit" className="button" aria-disabled={busy || !desk.open}>
          Make a key
        </button>
        <p className="says" role="status" data-bad="true">
          {says}
        </p>
      </form>
      <div className="bench-out">
        {made && (
          <div className="steps">
            <p>
              <strong>This is the key for {made.name}.</strong> Copy it now. We only keep a fingerprint of it,
              so it can’t be shown again.
            </p>
            <Copyable text={made.key} label="Copy the key" />
            <Connect secret={made.key} canRent={made.canRent} />
            <button type="button" className="quiet" onClick={() => setMade(null)}>
              I have it, hide the key
            </button>
          </div>
        )}
        {desk.keys.length === 0 ? (
          <p className="bench-idle">No keys yet.</p>
        ) : (
          <ul className="keys">
            {desk.keys.map((k) => (
              <li key={k.id}>
                <p>
                  <strong>{k.name}</strong> <code translate="no">…{k.hint}</code>
                </p>
                <p className="aside">
                  {dollars(cents(BigInt(k.usedTodayMicro)))} of {dollars(k.dailyLimitUsd)} used today.{" "}
                  {k.canRent &&
                    (k.canUseDisks ? "May rent machines and use kept disks. " : "May rent machines. ")}
                  {k.lastUsedAt ? `Last used ${when(k.lastUsedAt)}.` : "Never used."}
                </p>
                {sure === k.id ? (
                  <div className="actions">
                    <button
                      type="button"
                      className="button is-danger"
                      aria-disabled={busy}
                      onClick={() => stop(k.id)}
                    >
                      Yes, switch it off for good
                    </button>
                    <button type="button" className="quiet" onClick={() => setSure(null)}>
                      Keep it
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="quiet"
                    aria-label={`Switch off ${k.name}`}
                    onClick={() => setSure(k.id)}
                  >
                    Switch off
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
