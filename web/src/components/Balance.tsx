import { useCallback, useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import AccountTools from "./AccountTools";
import Gate from "./Gate";
import { cents, dollars, fromUnits, micro, toUnits, txUrl, when } from "../lib/money";
import { usePolling } from "../lib/polling";
import { api, ApiError, say, useAccount } from "../lib/session";
import { refreshAccount } from "../scripts/account";

type Hash = `0x${string}`;
interface Info {
  open: boolean;
  receiver: Hash | null;
  usdg: Hash;
  minTopupUsd: string;
  maxTopupUsd: string;
  ethUsd: string | null;
}
interface Withdrawal {
  id: string;
  status: "review" | "queued" | "sending" | "paid" | "returned";
  amountUsd: string;
  txHash: string | null;
  note: string | null;
  /** Nothing was signed for it yet, so the account may still take it back. */
  cancellable: boolean;
  createdAt: string;
}
interface Out {
  open: boolean;
  balanceUsd: string;
  withdrawableUsd: string;
  withdrawableMicro: string;
  minUsd: string;
  withdrawals: Withdrawal[];
}
interface Entry {
  id: string;
  kind: string;
  amountUsd: string;
  asset: string | null;
  createdAt: string;
}
interface Seen {
  asset: "ETH" | "USDG";
  txHash: string;
  logIndex: number;
  amountRaw: string;
}
interface Deposits {
  deposits: (Seen & { status: "credited" | "unpriced"; createdAt: string })[];
  confirming: Seen[];
  chain: object | null;
}
interface Book {
  info: Info;
  out: Out;
  entries: Entry[];
}

const KINDS: Record<string, string> = {
  deposit: "Added",
  token_deposit: "Added with the token",
  reserve: "Set aside for a machine",
  release: "Set-aside returned",
  spend: "Machine time",
  ai: "AI API, one day",
  disk: "Kept disks, one day",
  refund: "Refund",
  adjustment: "Correction by Noderune",
  withdrawal: "Withdrawn",
  withdrawal_returned: "Withdrawal returned",
};
const STATUS: Record<Withdrawal["status"], string> = {
  review: "A person checks this one first",
  queued: "Waiting to be sent",
  sending: "Sent. It counts as paid in about 10 minutes, once the block is final",
  paid: "Paid to your wallet",
  returned: "Back in your balance",
};
/** Less than this is not sent, not even to empty an account. Same limit as the API. */
const DUST = 100_000n;
const OPEN = ["review", "queued", "sending"];
const units = (a: "ETH" | "USDG", raw: string) => `${fromUnits(BigInt(raw), a === "ETH" ? 18 : 6, 6)} ${a}`;

const EXAMPLE = (
  <dl className="expect">
    <dt>Added 25 USDG</dt>
    <dd>+$25.00</dd>
    <dt>Small machine, 4 hours</dt>
    <dd>−$0.33</dd>
    <dt>Left, and yours to take out</dt>
    <dd>$24.67</dd>
  </dl>
);

export default function Balance() {
  const { address } = useAccount();
  return (
    <Gate
      why="Your balance, what every tool is doing for you, and the way to take your money out again."
      example={EXAMPLE}
    >
      <Money key={address} address={address!} />
    </Gate>
  );
}

function Money({ address }: { address: string }) {
  const [book, setBook] = useState<Book | null>(null);
  const [seen, setSeen] = useState<Deposits | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [tab, setTab] = useState<"in" | "out">("in");
  const alive = useRef(true);
  /** The number of the last question, and of the ones whose answers are on the page. */
  const turn = useRef({ asked: 0, book: 0, seen: 0 });

  const read = useCallback(async () => {
    const mine = ++turn.current.asked;
    // A slow answer never replaces one to a later question.
    const newest = (part: "book" | "seen") => {
      if (!alive.current || mine < turn.current[part]) return false;
      turn.current[part] = mine;
      return true;
    };
    // This one reads the chain, so it can be slow or fail. The balance does not wait for it.
    void api<Deposits>("deposits").then(
      (d) => newest("seen") && setSeen(d),
      () => undefined,
    );
    try {
      const [info, out, ledger] = await Promise.all([
        api<Info>("payment-info"),
        api<Out>("withdrawals"),
        api<{ entries: Entry[] }>("ledger?limit=100"),
      ]);
      if (!newest("book")) return;
      setBook({ info, out, entries: ledger.entries });
      setProblem(null);
      refreshAccount();
    } catch (err) {
      if (newest("book")) setProblem(say(err));
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void read();
    return () => {
      alive.current = false;
    };
  }, [read]);

  const unpriced = seen?.deposits.filter((d) => d.status === "unpriced") ?? [];
  const coming = [...(seen?.confirming ?? []), ...unpriced];
  const leaving = book?.out.withdrawals.filter((w) => OPEN.includes(w.status)) ?? [];
  const waiting = coming.length + leaving.length > 0;
  usePolling(read, waiting ? 15_000 : null);

  if (!book)
    return (
      <div className="gate" role="status">
        <p className="gate-why">{problem ?? "Reading your balance…"}</p>
        {problem && (
          <button type="button" className="button" onClick={() => void read()}>
            Try again
          </button>
        )}
      </div>
    );

  const { out, info, entries } = book;
  return (
    <>
      <div className="money">
        <div className="money-now">
          <h2 className="sr">What you have</h2>
          <p className="money-sum">{dollars(out.balanceUsd)}</p>
          <p>
            {Number(out.balanceUsd) <= 0
              ? "Money here rents machines. Every check is free and needs none of it."
              : out.balanceUsd === out.withdrawableUsd
                ? "All of it is yours to spend or to withdraw."
                : `${dollars(out.withdrawableUsd)} of it can be withdrawn. The rest is credit you can spend here.`}
          </p>
          {problem && <p className="money-stale">This may be out of date. {problem}</p>}
        </div>
        <div className="desk">
          <div className="switch" role="group" aria-label="What do you want to do">
            <button type="button" aria-pressed={tab === "in"} onClick={() => setTab("in")}>
              Add money
            </button>
            <button type="button" aria-pressed={tab === "out"} onClick={() => setTab("out")}>
              Take it out
            </button>
          </div>
          {/* Both stay mounted: what was typed or signed is not lost by looking at the other one. */}
          <div hidden={tab !== "in"}>
            {info.open && info.receiver ? (
              <AddMoney address={address} info={info} receiver={info.receiver} done={read} />
            ) : (
              <Closed />
            )}
          </div>
          <div hidden={tab !== "out"}>
            <TakeOut address={address} out={out} busyWith={leaving[0] ?? null} done={read} />
          </div>
        </div>
      </div>

      {waiting && (
        <section className="coming" aria-live="polite">
          <h2>On its way</h2>
          <ul>
            {coming.map((c) => (
              <li key={`${c.txHash}${c.logIndex}`}>
                <strong>{units(c.asset, c.amountRaw)}</strong>
                <span>
                  {unpriced.includes(c as (typeof unpriced)[number])
                    ? "Arrived. Waiting for a fair ETH price"
                    : "Seen on chain. It joins your balance in about 10 minutes"}
                </span>
                <a href={txUrl(c.txHash)} target="_blank" rel="noreferrer">
                  Transaction
                </a>
              </li>
            ))}
            {leaving.map((w) => (
              <Leaving key={w.id} w={w} done={read} />
            ))}
          </ul>
        </section>
      )}

      <AccountTools address={address} />

      <section className="history">
        <h2>Every movement</h2>
        {entries.length === 0 ? (
          <p className="wide">
            Nothing yet. Whatever goes in, out or aside will be listed here, line by line.
          </p>
        ) : (
          <table>
            <thead className="sr">
              <tr>
                <th scope="col">When</th>
                <th scope="col">What</th>
                <th scope="col">Amount</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td>
                    <time dateTime={e.createdAt}>{when(e.createdAt)}</time>
                  </td>
                  <th scope="row">
                    {e.kind === "adjustment" && !e.amountUsd.startsWith("-")
                      ? "Credit from Noderune"
                      : (KINDS[e.kind] ?? e.kind)}
                    {e.kind === "deposit" && e.asset ? ` in ${e.asset}` : ""}
                  </th>
                  <td data-in={!e.amountUsd.startsWith("-")}>{dollars(e.amountUsd, true)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {out.withdrawals.some((w) => !OPEN.includes(w.status)) && (
          <details className="past">
            <summary>Past withdrawals</summary>
            <ul>
              {out.withdrawals
                .filter((w) => !OPEN.includes(w.status))
                .map((w) => (
                  <Leaving key={w.id} w={w} done={read} />
                ))}
            </ul>
          </details>
        )}
      </section>
    </>
  );
}

function Closed() {
  return (
    <div className="desk-body">
      <p className="desk-lead">Adding money isn’t open yet.</p>
      <p>There is no address to pay to. If someone gives you one and says it’s ours, it’s a scam.</p>
      <p>
        <a className="more" href="/docs/pay">
          How paying will work
        </a>
      </p>
    </div>
  );
}

function AddMoney({
  address,
  info,
  receiver,
  done,
}: {
  address: string;
  info: Info;
  receiver: Hash;
  done: () => Promise<void>;
}) {
  const id = useId();
  const [asset, setAsset] = useState<"ETH" | "USDG">("ETH");
  /** USDG by signature, with the fee on us. Off by default: wallets warn about permissions, and they are right to. */
  const [gasless, setGasless] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean; tx?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  /** A signature that may or may not have reached us. It is sent again, never replaced by a second one. */
  const signed = useRef<{ value: bigint; body: { validBefore: string } } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const raw = toUnits(text, asset === "ETH" ? 18 : 6);
  // Millionths of a dollar, for the hint and the limits only. What counts is worked out when it arrives.
  const worth =
    raw === null
      ? null
      : asset === "USDG"
        ? raw
        : info.ethUsd === null
          ? null
          : (raw * micro(info.ethUsd)) / 10n ** 18n;
  const limit =
    worth === null
      ? null
      : worth < micro(info.minTopupUsd)
        ? `The smallest top-up is $${info.minTopupUsd}.`
        : worth > micro(info.maxTopupUsd)
          ? `One top-up can be up to ${dollars(info.maxTopupUsd)}.`
          : null;
  const wrong =
    text !== "" && raw === null ? "Type an amount like 25 or 0.01, with a dot for decimals." : limit;

  async function follow(topup: string) {
    for (let i = 0; i < 60 && alive.current; i++) {
      const t = await api<{ status: string; txHash: string | null }>(`topup/${topup}`).catch(() => null);
      if (!alive.current) return;
      if (t?.status === "confirmed") {
        signed.current = null;
        setText("");
        setSays({
          text: "Paid. It joins your balance in about 10 minutes, once the block is final.",
          ...(t.txHash ? { tx: t.txHash } : {}),
        });
        return done();
      }
      if (t && ["failed", "expired", "consumed"].includes(t.status)) {
        signed.current = null;
        setSays(
          t.status === "consumed"
            ? {
                text: "This permission was already used on chain. If it paid us, it shows up here in a few minutes.",
              }
            : {
                text: "The payment did not go through and your USDG did not move. Try again, or send it yourself.",
                bad: true,
              },
        );
        return done();
      }
      await new Promise((r) => setTimeout(r, 4_000));
    }
    if (alive.current)
      setSays({ text: "This is taking longer than usual. It will show up here once it lands." });
  }

  async function pay(e: SyntheticEvent) {
    e.preventDefault();
    if (busy || raw === null || wrong) return;
    setBusy(true);
    setSays({ text: "Open your wallet and compare what it shows with the lines above." });
    try {
      const wallet = await import("../scripts/wallet");
      const old = signed.current;
      // Its fate is unknown, so a second payment could be taken on top of it.
      if (
        asset === "USDG" &&
        old &&
        (!gasless || old.value !== raw) &&
        Number(old.body.validBefore) * 1000 > Date.now()
      )
        throw new Error(
          `Your permission for ${fromUnits(old.value, 6)} USDG may still go through. Tick the box and put that amount back to send the same one again, or wait for it to lapse at ${when(new Date(Number(old.body.validBefore) * 1000).toISOString())}.`,
        );
      if (asset === "ETH" || !gasless) {
        const tx = await (asset === "ETH"
          ? wallet.send(address, { to: receiver, value: raw })
          : wallet.sendToken(address, { token: info.usdg, to: receiver, value: raw }));
        if (!alive.current) return;
        setText("");
        setSays({ text: "Sent. It joins your balance in about 10 minutes, once the block is final.", tx });
        setTimeout(() => alive.current && void done(), 4_000);
      } else {
        const usable = old && old.value === raw && Number(old.body.validBefore) * 1000 - Date.now() > 180_000;
        const body = usable
          ? old.body
          : await wallet.signTopup(address, { usdg: info.usdg, receiver, value: raw });
        // Another account was picked while the wallet was open: this permission is not used.
        if (!alive.current) return;
        signed.current = { value: raw, body };
        setSays({ text: "Signed. We are sending it now and paying the network fee." });
        const t = await api<{ id: string }>("topup/usdg", { body });
        await follow(t.id);
      }
    } catch (err) {
      // Only an answer that says no ends this signature. Silence may mean that it arrived.
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429)
        signed.current = null;
      if (alive.current)
        setSays({
          bad: true,
          text: say(err, {
            offline:
              "We can’t tell whether your signature arrived. Press the button again: the same one is sent, so you can’t pay twice.",
            invalid_authorization:
              "USDG would refuse this payment. Check that your wallet holds enough USDG.",
            payments_closed: "Adding money isn’t open right now.",
            too_many_pending: "A few top-ups are still on their way. Let them land first.",
          }),
        });
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <form className="desk-body" onSubmit={(e) => void pay(e)} noValidate>
      <fieldset className="coin" disabled={busy}>
        <legend>Pay with</legend>
        {(["ETH", "USDG"] as const).map((a) => (
          <label key={a}>
            <input
              type="radio"
              name={`${id}-coin`}
              checked={asset === a}
              onChange={() => {
                setAsset(a);
                setText("");
                setSays(null);
              }}
            />
            <span>{a}</span>
          </label>
        ))}
      </fieldset>
      {asset === "USDG" && (
        <label className="tick">
          <input
            type="checkbox"
            checked={gasless}
            disabled={busy}
            onChange={(e) => {
              setGasless(e.target.checked);
              setSays(null);
            }}
          />
          <span>
            I have no ETH for the network fee
            <small>
              You sign a permission for the exact amount, and we send it and pay the fee. Your wallet may show
              a strong warning, because scammers ask for permissions too.
            </small>
          </span>
        </label>
      )}
      <label htmlFor={`${id}-amount`}>How much</label>
      <div className="amount">
        <input
          id={`${id}-amount`}
          inputMode="decimal"
          autoComplete="off"
          placeholder={asset === "ETH" ? "0.01" : "25"}
          value={text}
          disabled={busy}
          aria-invalid={wrong ? true : undefined}
          aria-describedby={`${id}-hint`}
          onChange={(e) => {
            setText(e.target.value);
            setSays(null);
          }}
        />
        <span>{asset}</span>
      </div>
      <p className="aside" id={`${id}-hint`}>
        {wrong ??
          (asset === "USDG"
            ? "1 USDG is 1 dollar of balance."
            : worth !== null
              ? `About ${dollars(cents(worth, true))} right now.`
              : "")}
        {!wrong &&
          asset === "ETH" &&
          " You get the rate when it arrives, or the lowest in the minutes after."}
      </p>
      {raw !== null && !wrong && (
        <dl className="expect">
          <dt>Your wallet will ask you to</dt>
          <dd>
            {asset === "ETH" ? "send a payment" : gasless ? "sign a one-time permission" : "send a payment"}
          </dd>
          <dt>Amount</dt>
          <dd>{`${fromUnits(raw, asset === "ETH" ? 18 : 6)} ${asset}`}</dd>
          <dt>To</dt>
          <dd>
            <code>{receiver}</code>
          </dd>
          {asset === "USDG" && gasless && (
            <>
              <dt>Works</dt>
              <dd>once, for one hour. We pay the network fee.</dd>
            </>
          )}
        </dl>
      )}
      <button type="submit" className="button" aria-disabled={busy || raw === null || wrong !== null}>
        {busy ? "Waiting…" : asset === "ETH" ? "Send ETH" : gasless ? "Sign for USDG" : "Send USDG"}
      </button>
      {says && (
        <p className="says" data-bad={says.bad ?? false} role="status">
          {says.text}{" "}
          {says.tx && (
            <a href={txUrl(says.tx)} target="_blank" rel="noreferrer">
              See the transaction
            </a>
          )}
        </p>
      )}
      <details className="byhand">
        <summary>Rather send it yourself?</summary>
        <p>Send ETH or USDG on Robinhood Chain, from the wallet you signed in with, to:</p>
        <code>{receiver}</code>
        <button
          type="button"
          className="quiet"
          onClick={() =>
            void navigator.clipboard.writeText(receiver).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? "Copied. Compare the first and last characters after pasting" : "Copy the address"}
        </button>
        <p>
          <strong>Never from an exchange.</strong> We credit the wallet a payment comes from, and an
          exchange’s wallet isn’t yours. Other networks and other tokens, USDT included, are not credited.
        </p>
      </details>
    </form>
  );
}

function TakeOut({
  address,
  out,
  busyWith,
  done,
}: {
  address: string;
  out: Out;
  busyWith: Withdrawal | null;
  done: () => Promise<void>;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean } | null>(null);
  const most = BigInt(out.withdrawableMicro);
  const amount = all ? most : toUnits(text, 6);
  const smallest = toUnits(out.minUsd, 6) ?? 0n;
  const wrong =
    !all && text !== "" && amount === null
      ? "Type an amount like 25 or 12.50, with a dot for decimals."
      : amount !== null && amount > most
        ? `You can withdraw up to ${dollars(out.withdrawableUsd)}.`
        : amount !== null && amount < smallest && amount !== most
          ? `The smallest withdrawal is $${out.minUsd}, unless you take everything.`
          : null;

  if (!out.open)
    return (
      <div className="desk-body">
        <p className="desk-lead">Withdrawals open together with top-ups.</p>
        <p>So you’ll never be able to put money in that you can’t take out again.</p>
      </div>
    );
  if (busyWith)
    return (
      <div className="desk-body">
        <p className="desk-lead">{dollars(busyWith.amountUsd)} is on its way out.</p>
        <p>{STATUS[busyWith.status]}. You can ask for the next withdrawal after this one.</p>
      </div>
    );
  if (most < DUST)
    return (
      <div className="desk-body">
        <p className="desk-lead">
          {most === 0n ? "There is nothing to withdraw." : "There is less than 10 cents to withdraw."}
        </p>
        <p>
          {most === 0n
            ? "Money you add and don’t spend can be taken out here, at any time."
            : "Sending that little costs more than it is worth. You can still spend it here."}
        </p>
      </div>
    );

  async function ask(e: SyntheticEvent) {
    e.preventDefault();
    if (busy || amount === null || wrong) return;
    setBusy(true);
    setSays(null);
    try {
      await api("withdrawals", { body: { amountUsd: all ? "all" : fromUnits(amount, 6) } });
      setText("");
      setAll(false);
    } catch (err) {
      setSays({
        bad: true,
        text: say(err, {
          offline:
            "We can’t tell whether your request arrived. Look at “On its way” in a moment before you try again.",
          insufficient_credit: "Your balance changed in the meantime. Look at the new amount and try again.",
          too_many_today: "You can ask for five withdrawals in 24 hours. Try again tomorrow.",
          open_withdrawal: "Another withdrawal is still on its way.",
          payments_closed: "Withdrawals are paused right now. Your balance stays as it is.",
        }),
      });
    }
    // Until the list is read again the form would still offer what was just asked for.
    await done();
    setBusy(false);
  }

  return (
    <form className="desk-body" onSubmit={(e) => void ask(e)} noValidate>
      <label htmlFor={`${id}-out`}>How much</label>
      <div className="amount">
        <input
          id={`${id}-out`}
          inputMode="decimal"
          autoComplete="off"
          placeholder="25"
          value={all ? fromUnits(most, 6) : text}
          disabled={busy}
          aria-invalid={wrong ? true : undefined}
          aria-describedby={`${id}-ohint`}
          onChange={(e) => {
            setAll(false);
            setText(e.target.value);
            setSays(null);
          }}
        />
        <span>USDG</span>
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => {
            setAll(true);
            setSays(null);
          }}
        >
          All of it
        </button>
      </div>
      <p className="aside" id={`${id}-ohint`}>
        {wrong ?? "Paid in USDG, whatever you paid in with. We pay the network fee."}
      </p>
      <dl className="expect">
        <dt>Goes to</dt>
        <dd>
          <code>{address}</code>
        </dd>
        <dt>Why not elsewhere</dt>
        <dd>Someone who gets into your session should not be able to choose the address.</dd>
      </dl>
      <button type="submit" className="button" aria-disabled={busy || amount === null || wrong !== null}>
        {busy ? "Asking…" : "Withdraw to my wallet"}
      </button>
      {says && (
        <p className="says" data-bad={says.bad ?? false} role="status">
          {says.text}
        </p>
      )}
    </form>
  );
}

function Leaving({ w, done }: { w: Withdrawal; done: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const cancel = async () => {
    if (busy) return;
    setBusy(true);
    // If it is too late to cancel, the fresh list says where it is now.
    await api(`withdrawals/${w.id}/cancel`, { body: {} }).catch(() => null);
    await done();
    setBusy(false);
  };
  return (
    <li>
      <strong>{dollars(`-${w.amountUsd}`)}</strong>
      <span>
        {STATUS[w.status]}
        {w.note && w.status !== "paid" && w.status !== "review" ? `. ${w.note}` : ""}
      </span>
      {w.txHash && (w.status === "sending" || w.status === "paid") ? (
        <a href={txUrl(w.txHash)} target="_blank" rel="noreferrer">
          Transaction
        </a>
      ) : w.cancellable ? (
        <button type="button" className="quiet" aria-disabled={busy} onClick={() => void cancel()}>
          Cancel it
        </button>
      ) : (
        <time dateTime={w.createdAt}>{when(w.createdAt)}</time>
      )}
    </li>
  );
}
