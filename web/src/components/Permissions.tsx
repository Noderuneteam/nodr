import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { encodeFunctionData, erc20Abi, isAddress, type Address } from "viem";
import { short } from "../lib/explain";
import { headline, keyOf, reasons, type Permission, type Report } from "../lib/permissions";
import { api, say, useAccount } from "../lib/session";
import { connectOrSignIn } from "../scripts/account";

const EXPLORER = "https://robinhoodchain.blockscout.com/address/";
/** Enough to act on. Wallets full of worthless tokens can have hundreds of rows. */
const FIRST = 25;
const TROUBLE = {
  busy: "Many people are checking right now. Try again in a few seconds.",
  permissions_unavailable:
    "The chain did not answer, so we can’t say what is open. That is not an all-clear. Try again in a minute.",
};
const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

type Row =
  { phase: "ask" | "wait" | "done"; text?: string } | { phase: "idle"; text?: string; bad?: boolean };

export default function Permissions() {
  const { address: mine } = useAccount();
  const [who, setWho] = useState("");
  const touched = useRef(false);
  const [report, setReport] = useState<Report | null>(null);
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [shown, setShown] = useState(FIRST);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The connected wallet is what most people want to check, but never over something they typed.
  useEffect(() => {
    if (mine && !touched.current) setWho(mine);
  }, [mine]);

  const read = (address: string) =>
    api<Report>("permissions", { body: { address }, anonymous: true, timeoutMs: 45_000 });

  const start = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    const address = who.trim();
    if (!isAddress(address, { strict: false })) {
      setReport(null);
      return setProblem(
        address
          ? "That isn’t a wallet address. It starts with 0x and has 42 characters."
          : "Paste a wallet address, or connect your wallet.",
      );
    }
    setBusy(true);
    setProblem(null);
    setReport(null);
    setRows({});
    setShown(FIRST);
    try {
      setReport(await read(address));
    } catch (err) {
      setProblem(say(err, TROUBLE));
    } finally {
      setBusy(false);
    }
  };

  const takeBack = async (p: Permission) => {
    if (!report) return;
    if (!mine) return connectOrSignIn();
    const key = keyOf(p);
    const row = (r: Row) => setRows((all) => ({ ...all, [key]: r }));
    row({
      phase: "ask",
      text: "Confirm it in your wallet. It sets the permission to 0 and costs only the network fee.",
    });
    try {
      const w = await import("../scripts/wallet");
      const hash = await w.send(mine, {
        to: p.token as Address,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "approve",
          args: [p.spender as Address, 0n],
        }),
      });
      row({ phase: "wait", text: "Sent. Waiting for the chain…" });
      const ok = await w.landed(hash);
      if (ok === false)
        return row({
          phase: "idle",
          bad: true,
          text: "It failed on the chain. The permission is still open.",
        });
      if (ok === null)
        return row({
          phase: "idle",
          text: "Your wallet has no answer yet. Check again in a minute to see if it is gone.",
        });
      // Some wallets let people edit the number before they confirm, so the chain has the last word.
      // Only the token's own answer of exactly 0 counts. No answer is not a yes.
      const now = await w.allowance(p.token as Address, report.address as Address, p.spender as Address);
      if (now === null)
        return row({ phase: "idle", text: "It went through. Check again in a minute to be sure." });
      if (now > 0n)
        return row({
          phase: "idle",
          bad: true,
          text: "It went through, but the permission is not at 0 yet. Check again in a minute.",
        });
      row({ phase: "done", text: "Taken back. This address can’t take it any more." });
    } catch (err) {
      row({ phase: "idle", bad: true, text: say(err) });
    }
  };

  const all = report?.permissions ?? [];
  const left = all.filter((p) => rows[keyOf(p)]?.phase !== "done");
  const danger = left.filter((p) => p.level === "danger").length;
  const working = Object.values(rows).some((r) => r.phase === "ask" || r.phase === "wait");

  return (
    <>
      <div className="bench">
        <form className="bench-in" onSubmit={start} noValidate>
          <label htmlFor="pm-who">Wallet to check</label>
          <input
            id="pm-who"
            value={who}
            spellCheck={false}
            autoComplete="off"
            placeholder="0x…"
            aria-describedby="pm-note"
            disabled={busy || working}
            onChange={(e) => {
              touched.current = true;
              setWho(e.target.value);
              setProblem(null);
              setReport(null);
            }}
          />
          <p className="aside" id="pm-note">
            Free, and no sign-in. You can check any address. We don’t keep it.
          </p>
          <div className="actions">
            <button type="submit" className="button" aria-disabled={busy || working}>
              {busy ? "Asking the chain…" : report ? "Check again" : "Check permissions"}
            </button>
            {!mine && (
              <button type="button" className="quiet" onClick={connectOrSignIn}>
                Connect my wallet
              </button>
            )}
          </div>
        </form>
        <div className="bench-out" aria-live="polite">
          {problem ? (
            <p className="problem" role="alert">
              {problem}
            </p>
          ) : report ? (
            <Summary report={report} left={left.length} danger={danger} />
          ) : (
            <p className="bench-idle">
              {busy
                ? "Reading what this wallet holds, and who may take it. A few seconds."
                : "Here you’ll see every address that may still take tokens out of the wallet."}
            </p>
          )}
        </div>
      </div>
      {all.length > 0 && !problem && (
        <ul className="permits">
          {all.slice(0, shown).map((p) => (
            <Item
              key={keyOf(p)}
              p={p}
              row={rows[keyOf(p)] ?? { phase: "idle" }}
              mine={same(mine, report!.address)}
              connected={!!mine}
              owner={report!.address}
              locked={working}
              onTake={() => void takeBack(p)}
            />
          ))}
        </ul>
      )}
      {all.length > shown && !problem && (
        <button type="button" className="button is-second" onClick={() => setShown(all.length)}>
          Show the other {(all.length - shown).toLocaleString("en-US")}
        </button>
      )}
    </>
  );
}

function Summary({ report: r, left, danger }: { report: Report; left: number; danger: number }) {
  const since =
    r.since === null
      ? null
      : new Date(r.since * 1000).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "long",
          year: "numeric",
        });
  return (
    <>
      <p className="finding-word" data-level={danger ? "high" : undefined}>
        {left === 0
          ? r.complete
            ? "None found"
            : "Not fully checked"
          : `${left} open ${left === 1 ? "permission" : "permissions"}`}
      </p>
      <p>
        {danger
          ? `${danger === 1 ? "One of them looks" : `${danger} of them look`} dangerous. Start at the top of the list.`
          : left
            ? "Keep the ones of apps you still use. Take back the rest."
            : r.complete
              ? r.tokensUnread > 0
                ? "We found no address that may take the tokens we could read."
                : "We found no address that may take the tokens this wallet holds."
              : "We found none, but some answers were missing. That is not an all-clear. Check again in a minute."}
      </p>
      <p className="aside">
        We looked at {r.tokensRead.toLocaleString("en-US")} tokens; this wallet holds{" "}
        {r.tokensHeld.toLocaleString("en-US")} of them.{" "}
        {r.tokensLeftOut > 0 &&
          `Not looked at: the ${r.tokensLeftOut.toLocaleString("en-US")} tokens with the fewest permissions. `}
        {since && `Permissions from before ${since} show only if the app is a common one. `}
        {r.tokensUnread > 0 &&
          `${r.tokensUnread.toLocaleString("en-US")} gave no usable answer, so we know nothing about them. `}
        {!r.complete && left > 0 && "Some answers were missing, so the list can be too short. "}
        NFTs are not included.
      </p>
    </>
  );
}

function Item(o: {
  p: Permission;
  row: Row;
  mine: boolean;
  connected: boolean;
  owner: string;
  locked: boolean;
  onTake: () => void;
}) {
  const { p, row } = o;
  const name = headline(p);
  const done = row.phase === "done";
  return (
    <li data-level={done ? "done" : p.level}>
      <div>
        <h3>{name}</h3>
        <p className="permit-who">
          {p.spenderName ?? (p.spenderKind === "contract" ? "Contract" : "Wallet")}{" "}
          <a href={EXPLORER + p.spender} target="_blank" rel="noreferrer" title={p.spender}>
            <code translate="no">{short(p.spender)}</code>
          </a>{" "}
          may take it. The token is{" "}
          <a href={EXPLORER + p.token} target="_blank" rel="noreferrer" title={p.token}>
            <code translate="no">{short(p.token)}</code>
          </a>
          .
        </p>
        {!done && reasons(p).map((r) => <p key={r}>{r}</p>)}
        <p className="says" role="status" data-bad={row.phase === "idle" && row.bad ? "true" : undefined}>
          {row.text}
        </p>
      </div>
      {!done && !p.imitates && (
        <div className="permit-act">
          {!o.connected || o.mine ? (
            <button
              type="button"
              className={p.level === "danger" ? "button" : "button is-second"}
              aria-label={o.connected ? `Take back: ${name}, ${short(p.spender)}` : undefined}
              disabled={o.locked}
              onClick={o.onTake}
            >
              {row.phase === "ask"
                ? "Look at your wallet"
                : row.phase === "wait"
                  ? "Taking it back…"
                  : o.connected
                    ? "Take it back"
                    : "Connect to take it back"}
            </button>
          ) : (
            <p className="aside">Only {short(o.owner)} can take this back. Switch to it in your wallet.</p>
          )}
        </div>
      )}
    </li>
  );
}
