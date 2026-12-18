import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { findSecrets } from "../../../packages/ai/src/guard";
import { when } from "../lib/money";
import { usePolling } from "../lib/polling";
import { api, say, useAccount } from "../lib/session";
import Gate from "./Gate";

type Kind = "tx" | "address" | "domain";
interface Row {
  id: string;
  kind: Kind;
  target: string;
  status: "pending" | "needs_review" | "verified" | "rejected";
  createdAt: string;
  decidedAt: string | null;
}
const STATUS: Record<Row["status"], string> = {
  pending: "Machines are checking it",
  needs_review: "Waiting for a person",
  verified: "Verified. Every check warns about it",
  rejected: "Not listed. The evidence wasn’t enough",
};
const KIND: Record<Kind, string> = { tx: "Transaction", address: "Address", domain: "Website" };
const ERRORS = {
  invalid_target:
    "That isn’t something we can list. Paste a transaction hash, the scammer’s address or the link, and nothing else.",
  too_many_open: "You have 10 reports open. Wait until one is decided, then send the next.",
  cooldown: "Several of your reports were rejected this week, so reporting is paused for you for a few days.",
};
const NOTE = 1000;

const kindOf = (t: string): Kind | null => {
  const s = t.trim();
  if (!s) return null;
  if (/^0x[0-9a-f]{64}$/i.test(s)) return "tx";
  if (/^0x[0-9a-f]{40}$/i.test(s)) return "address";
  return /^\S+\.\S+$/.test(s) && !s.startsWith("0x") ? "domain" : null;
};

const EXAMPLE = (
  <ul className="rows">
    <li data-status="verified">
      <code>claim-usdg.example</code>
      <strong>Verified. Every check warns about it</strong>
      <span>Website, sent 3 days ago</span>
    </li>
    <li>
      <code>0x4b1e09a7…9c0255</code>
      <strong>Waiting for a person</strong>
      <span>Transaction, sent an hour ago</span>
    </li>
    <li>
      <code>0x8d20f3c1…e17b40</code>
      <strong>Machines are checking it</strong>
      <span>Address, sent just now</span>
    </li>
  </ul>
);

export default function Report() {
  const { address } = useAccount();
  return (
    <Gate
      why="Ten seconds of your time, and the next person gets a red warning instead of your bad day."
      example={EXAMPLE}
    >
      <Form key={address} />
    </Gate>
  );
}

function Form() {
  const [target, setTarget] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean } | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const alive = useRef(true);
  const read = useCallback(async () => {
    const r = await api<{ reports: Row[] }>("reports").catch(() => null);
    if (r && alive.current) setRows(r.reports);
  }, []);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => void (alive.current = false);
  }, [read]);
  const open = rows?.some((r) => r.status === "pending" || r.status === "needs_review") ?? false;
  usePolling(read, open ? 30_000 : null);

  const kind = kindOf(target);
  const secret = findSecrets(`${target}\n${note}`).length > 0;
  const send = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy || secret) return;
    if (!kind)
      return setSays({
        text: target.trim() ? ERRORS.invalid_target : "Paste what hit you first.",
        bad: true,
      });
    setBusy(true);
    setSays(null);
    try {
      const before = rows?.length ?? 0;
      const r = await api<Row>("reports", {
        body: { kind, target: target.trim(), ...(note.trim() ? { note: note.trim() } : {}) },
      });
      const known = before > 0 && rows!.some((x) => x.id === r.id);
      setSays({
        text: known
          ? "You already reported this one. Its status is below."
          : "Sent. Thank you. You can follow it below.",
      });
      setTarget("");
      setNote("");
      await read();
    } catch (err) {
      setSays({ text: say(err, ERRORS), bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bench">
      <form className="bench-in" onSubmit={send} noValidate>
        <label htmlFor="rep-target">What hit you</label>
        <input
          id="rep-target"
          value={target}
          maxLength={2048}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          placeholder="Transaction hash, address or link"
          aria-describedby="rep-kind"
          onChange={(e) => {
            setTarget(e.target.value);
            setSays(null);
          }}
        />
        <p className="aside" id="rep-kind">
          {kind === "tx"
            ? "A transaction. That’s the strongest evidence there is."
            : kind === "address"
              ? "An address. If you have the transaction too, report that instead: it proves more."
              : kind === "domain"
                ? "A website. Use the full link, the way you got it."
                : "The transaction hash is best. You’ll find it in your wallet’s history."}
        </p>
        <label htmlFor="rep-note">How it reached you (optional)</label>
        <textarea
          id="rep-note"
          rows={4}
          maxLength={NOTE}
          value={note}
          placeholder="A DM from “support”, a search ad, a reply under a post…"
          onChange={(e) => {
            setNote(e.target.value);
            setSays(null);
          }}
        />
        <button type="submit" className="button" aria-disabled={busy || secret}>
          {busy ? "Sending…" : "Send the report"}
        </button>
        <p className="says" role="status" data-bad={secret || says?.bad}>
          {secret
            ? "There’s a recovery phrase or private key in there. Take it out: nobody needs it, and nothing was sent."
            : says?.text}
        </p>
      </form>
      <div className="bench-out">
        <h3>Your reports</h3>
        {rows === null ? (
          <p className="bench-idle">Looking them up…</p>
        ) : rows.length === 0 ? (
          <p className="bench-idle">None yet. What you send shows up here, with what happened to it.</p>
        ) : (
          <ul className="rows">
            {rows.map((r) => (
              <li key={r.id} data-status={r.status}>
                <code title={r.target}>
                  {r.kind === "domain" ? r.target : `${r.target.slice(0, 10)}…${r.target.slice(-6)}`}
                </code>
                <strong>{STATUS[r.status]}</strong>
                <span>
                  {KIND[r.kind]}, sent {when(r.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
