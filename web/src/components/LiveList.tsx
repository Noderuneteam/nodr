import { useEffect, useState } from "react";
import { REGISTRY } from "../lib/chain";
import { txUrl } from "../lib/money";

interface Root {
  id: string;
  root: string;
  leafCount: number;
  onchainVersion: string | null;
  txHash: string | null;
  createdAt: string;
}
interface Entry {
  kind: "address" | "domain";
  value: string;
  reason: string;
}
interface Story {
  kind: "tx" | "address" | "domain";
  target: string;
  reportedAt: string;
  decidedAt: string;
  entries: Entry[];
  published: { root: string; version: string | null; txHash: string | null; at: string } | null;
}
interface Live {
  root: Root;
  entries: Entry[];
  stories: Story[];
}

const SHOWN = 8;
const clock = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});
const at = (iso: string) => `${clock.format(new Date(iso))} UTC`;
const get = async <T,>(path: string, signal: AbortSignal): Promise<T> => {
  const r = await fetch(`/api/v1/threats/${path}`, { credentials: "omit", signal });
  if (!r.ok) throw new Error(`threats/${path}: ${r.status}`);
  return r.json() as Promise<T>;
};

/** One report that became a block, with every step open to anyone. */
function Followed({ story }: { story: Story }) {
  const [says, setSays] = useState<string | null>(null);
  const entry = story.entries[0]!;
  const check = async () => {
    setSays("Checking…");
    try {
      const site = entry.kind === "domain";
      const r = await fetch(`/api/v1/check/${site ? "domain" : "address"}`, {
        method: "POST",
        credentials: "omit",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(site ? { url: entry.value } : { address: entry.value }),
      });
      if (!r.ok) throw new Error(String(r.status));
      const d = (await r.json()) as { verdict: string; findings: { code: string }[] };
      setSays(`${d.verdict}, because of ${d.findings.map((f) => f.code).join(" and ") || "nothing found"}.`);
    } catch {
      setSays("The check could not run. Try again in a minute.");
    }
  };
  return (
    <>
      <p className="followed">
        <code translate="no">{entry.value}</code>
      </p>
      <p>{entry.reason}</p>
      <ol className="relay">
        <li>
          <strong>Reported</strong>
          <span>{at(story.reportedAt)}</span>
        </li>
        <li>
          <strong>Confirmed by a person, and blocked in every check from then on</strong>
          <span>{at(story.decidedAt)}</span>
        </li>
        <li>
          <strong>Sealed on Robinhood Chain</strong>
          <span>
            {story.published ? (
              <>
                {at(story.published.at)}
                {story.published.txHash && (
                  <>
                    , <a href={txUrl(story.published.txHash)}>see the transaction</a>
                  </>
                )}
              </>
            ) : (
              "On its way. It takes a few minutes."
            )}
          </span>
        </li>
      </ol>
      <div className="actions">
        <button type="button" className="button" onClick={() => void check()}>
          Check it now
        </button>
      </div>
      <p className="says" role="status">
        {says}
      </p>
    </>
  );
}

export default function LiveList() {
  const [live, setLive] = useState<Live | null | "failed" | "empty">(null);
  const [find, setFind] = useState("");
  useEffect(() => {
    const stop = new AbortController();
    const read = async () => {
      const { onchain } = await get<{ onchain: Root | null }>("root", stop.signal);
      if (!onchain?.leafCount) return setLive("empty");
      const [{ entries }, { reports }] = await Promise.all([
        get<{ entries: Entry[] }>(`dataset/${onchain.id}`, stop.signal),
        get<{ reports: Story[] }>("reports", stop.signal),
      ]);
      setLive({ root: onchain, entries, stories: reports });
    };
    read().catch(() => stop.signal.aborted || setLive("failed"));
    return () => stop.abort();
  }, []);

  if (live === "failed")
    return <p className="bench-idle">The list could not be read. Reload the page to try again.</p>;
  if (live === "empty") return <p className="bench-idle">Nothing is on the list yet.</p>;
  if (!live)
    return (
      <p className="bench-idle" role="status">
        Reading the list…
      </p>
    );
  const wanted = find.trim().toLowerCase();
  const hits = live.entries.filter(
    (e) => e.value.includes(wanted) || e.reason.toLowerCase().includes(wanted),
  );
  const { root } = live;
  return (
    <div className="live-list">
      <div>
        <p className="count">{live.entries.length.toLocaleString("en-US")}</p>
        <p>entries, sealed with this fingerprint:</p>
        <code className="codebox" translate="no">
          {root.root}
        </code>
        <p className="aside">
          Version {root.onchainVersion} in{" "}
          <a href={`https://robinhoodchain.blockscout.com/address/${REGISTRY}`}>the registry contract</a>
          {root.txHash && (
            <>
              , written by <a href={txUrl(root.txHash)}>this transaction</a>
            </>
          )}
          . <a href={`/api/v1/threats/dataset/${root.id}`}>Download the whole list</a> and{" "}
          <a href="/docs/verify">rebuild it yourself</a>.
        </p>
        <label htmlFor="l-f">Find an entry</label>
        <input
          id="l-f"
          type="search"
          value={find}
          spellCheck={false}
          autoComplete="off"
          placeholder="Name, address or reason"
          onChange={(e) => setFind(e.target.value)}
        />
        <ul className="entries" translate="no">
          {hits.slice(0, SHOWN).map((e) => (
            <li key={e.kind + e.value}>
              <code>{e.value}</code>
              <span>{e.reason}</span>
            </li>
          ))}
        </ul>
        <p className="aside" role="status">
          {hits.length === 0
            ? "Not on our list. That doesn’t make it safe."
            : hits.length > SHOWN
              ? `${(hits.length - SHOWN).toLocaleString("en-US")} more match.`
              : ""}
        </p>
      </div>
      {live.stories[0] && (
        <div>
          <h3>Follow one report</h3>
          <Followed story={live.stories[0]} />
        </div>
      )}
    </div>
  );
}
