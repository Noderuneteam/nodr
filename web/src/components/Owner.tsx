import { useCallback, useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import { encodeFunctionData, parseAbi } from "viem";
import Gate from "./Gate";
import { CONTRACT, PAYOUT, USDG } from "../lib/chain";
import { dollars, fromUnits, toUnits, txUrl, when } from "../lib/money";
import { usePolling } from "../lib/polling";
import { api, ApiError, say, useAccount } from "../lib/session";

type Hash = `0x${string}`;
interface Wallet {
  address: Hash;
  wei: string;
  usdgMicro: string;
  usdgUsd: string;
  ethUsd: string | null;
}
interface Overview {
  /** Null without an AI. Absent from an API that is older than this page. */
  aiOn?: boolean | null;
  chain: { owner: Hash; contract: Wallet; payout: Wallet | null; settler: Wallet | null } | null;
  ethPriceUsd: string | null;
  owed: {
    balancesUsd: string;
    heldUsd: string;
    withdrawalsUsd: string;
    arrivingUsd: string | null;
    totalUsd: string;
  };
  spareMicro: string | null;
  spareUsd: string | null;
  waiting: { withdrawals: number; reports: number };
  openRentals: number;
  accounts: number;
}
interface Withdrawal {
  id: string;
  status: "review" | "queued" | "sending";
  amountUsd: string;
  amountMicro: string;
  to: Hash;
  createdAt: string;
  approvedBy: string | null;
  note: string | null;
  txHash: Hash | null;
  attempts: number;
  /** A transfer was signed for it before, so the money may already have left. */
  wasSigned: boolean;
}
interface Report {
  id: string;
  kind: "tx" | "address" | "domain";
  target: string;
  createdAt: string;
  reporter: string;
  note: string | null;
  verdict: {
    outcome?: string;
    judge?: string;
    candidates?: { address: string; role?: string }[];
    outflows?: { asset: string; to: string; amount: string }[];
  } | null;
}
interface Data {
  overview: Overview;
  withdrawals: Withdrawal[];
  reports: Report[];
}

const receiverAbi = parseAbi([
  "function withdraw(address to, uint256 amount)",
  "function withdrawToken(address token, address to, uint256 amount)",
]);
const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && a.toLowerCase() === b?.toLowerCase();
const eth = (wei: string) => `${fromUnits(BigInt(wei), 18, 6)} ETH`;
const DECIDED = {
  was_sent: "A transfer for this was signed before. Look at the chain first, then tick the box.",
  already_decided: "This one was already decided. The list is up to date now.",
  not_found: "This wallet is not an owner of Noderune.",
};
const FACTS: Record<string, string> = {
  strong: "Someone else moved the reporter’s assets, and nothing came back.",
  weak: "The reporter sent this themselves or got something back. It may be a normal payment or trade.",
};
const OPINION: Record<string, string> = {
  agree: "The AI thinks it is theft.",
  disagree: "The AI does not think it is theft.",
  unsure: "The AI is not sure.",
};
const KIND: Record<Report["kind"], string> = { tx: "Transaction", address: "Address", domain: "Website" };

export default function Owner() {
  const { address } = useAccount();
  return (
    <Gate why="Sign in with an owner’s wallet." example={<p className="finding-word">Nothing to see</p>}>
      <Desk key={address} address={address!} />
    </Gate>
  );
}

function Desk({ address }: { address: string }) {
  const [data, setData] = useState<Data | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);

  const read = useCallback(async () => {
    try {
      const [overview, w, r] = await Promise.all([
        api<Overview>("admin/overview"),
        api<{ withdrawals: Withdrawal[] }>("admin/withdrawals"),
        api<{ reports: Report[] }>("admin/reports"),
      ]);
      if (!alive.current) return;
      setData({ overview, withdrawals: w.withdrawals, reports: r.reports });
      setProblem(null);
    } catch (err) {
      if (!alive.current) return;
      // Not an owner: whatever was on the page goes.
      if (err instanceof ApiError && err.status === 404) setData(null);
      setProblem(say(err, DECIDED));
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => {
      alive.current = false;
    };
  }, [read]);
  usePolling(read, 30_000);

  if (!data)
    return (
      <div className="gate" role="status">
        <p className="gate-why">{problem ?? "Reading…"}</p>
      </div>
    );
  const { overview: o, withdrawals, reports } = data;
  const review = withdrawals.filter((w) => w.status === "review");
  const onTheWay = withdrawals.filter((w) => w.status !== "review");
  return (
    <>
      <div className="money">
        <div className="money-now">
          <h2 className="sr">What is yours</h2>
          <p className="money-sum">{o.spareUsd === null ? "Unknown" : dollars(o.spareUsd)}</p>
          <p>
            {o.spareUsd === null
              ? "The chain could not be read just now, so nothing here says what is safe to take out."
              : o.spareUsd.startsWith("-")
                ? "You hold less than you owe. Top up the payout wallet before taking anything out."
                : "Yours if every user took their money out today."}
            {o.ethPriceUsd === null && o.chain ? " There is no fresh ETH price, so ETH is not counted." : ""}
          </p>
          {o.aiOn === false && (
            <p className="money-stale">
              The private AI is off for everyone. Its enclave runs software we have not reviewed, or could not
              be reached.
            </p>
          )}
          {problem && <p className="money-stale">This may be out of date. {problem}</p>}
        </div>
        <div className="desk">
          {o.chain ? (
            <TakeOut
              address={address}
              chain={o.chain}
              spareMicro={o.spareMicro}
              ethPriceUsd={o.ethPriceUsd}
              done={read}
            />
          ) : (
            <p className="desk-lead">Waiting for the chain.</p>
          )}
        </div>
      </div>

      <section className="coming">
        <h2>Withdrawals waiting for you</h2>
        {review.length === 0 ? (
          <p className="wide">None. Small ones are paid without you.</p>
        ) : (
          <ul>
            {review.map((w) => (
              <Decide key={w.id} w={w} float={o.chain?.payout?.usdgMicro ?? null} done={read} />
            ))}
          </ul>
        )}
        {o.waiting.withdrawals > review.length && (
          <p className="aside">{o.waiting.withdrawals} wait in all. The rest show up as you answer these.</p>
        )}
        {onTheWay.length > 0 && (
          <p className="aside">
            {onTheWay.length} more being paid,{" "}
            {dollars(
              fromUnits(
                onTheWay.reduce((n, w) => n + BigInt(w.amountMicro), 0n),
                6,
                2,
              ),
            )}{" "}
            in total.
          </p>
        )}
      </section>

      <section>
        <h2>Reports waiting for you</h2>
        {reports.length === 0 ? (
          <p className="wide">None.</p>
        ) : (
          <ul className="rows">
            {reports.map((r) => (
              <Judge key={r.id} r={r} done={read} />
            ))}
          </ul>
        )}
        {o.waiting.reports > reports.length && (
          <p className="aside">{o.waiting.reports} wait in all. The rest show up as you answer these.</p>
        )}
      </section>

      <section className="mine">
        <h2>Where the money is</h2>
        <ul>
          <Line
            name="Payment contract"
            w={o.chain?.contract}
            what="What users paid in. Only the treasury wallet can move it."
          />
          <Line
            name="Payout wallet"
            w={o.chain?.payout}
            what="Pays withdrawals. Keep USDG in it, and a little ETH for the fee."
          />
          <Line
            name="Settler wallet"
            w={o.chain?.settler}
            what="Pays the fee when someone tops up with a signature. Needs a little ETH."
          />
        </ul>
      </section>

      <section className="mine">
        <h2>What you owe users</h2>
        <ul>
          <li>
            <h3>{dollars(o.owed.balancesUsd)}</h3>
            <p>
              Balances on {o.accounts.toLocaleString("en-US")} {o.accounts === 1 ? "account" : "accounts"},
              gifts included
            </p>
          </li>
          <li>
            <h3>{dollars(o.owed.heldUsd)}</h3>
            <p>
              Set aside for {o.openRentals} running {o.openRentals === 1 ? "machine" : "machines"}
            </p>
          </li>
          <li>
            <h3>{dollars(o.owed.withdrawalsUsd)}</h3>
            <p>Withdrawals asked for and not paid yet</p>
          </li>
          <li>
            <h3>{o.owed.arrivingUsd === null ? "Unknown" : dollars(o.owed.arrivingUsd)}</h3>
            <p>Paid in a moment ago, and not on a balance yet</p>
          </li>
        </ul>
      </section>
    </>
  );
}

function Line({ name, w, what }: { name: string; w: Wallet | null | undefined; what: string }) {
  return (
    <li>
      <h3>{name}</h3>
      <p>
        {what}
        {w && (
          <>
            <br />
            <code>{w.address}</code>
          </>
        )}
      </p>
      <strong>{w ? `${dollars(w.usdgUsd)} and ${eth(w.wei)}` : "Not known"}</strong>
    </li>
  );
}

/** The contract pays out only to the treasury's own signature. This form just writes the transaction. */
function TakeOut({
  address,
  chain,
  spareMicro,
  ethPriceUsd,
  done,
}: {
  address: string;
  chain: NonNullable<Overview["chain"]>;
  spareMicro: string | null;
  ethPriceUsd: string | null;
  done: () => Promise<void>;
}) {
  const id = useId();
  const [asset, setAsset] = useState<"USDG" | "ETH">("USDG");
  const [to, setTo] = useState<"treasury" | "payout">("treasury");
  const [text, setText] = useState("");
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean; tx?: string } | null>(null);

  // Where money goes is written into this page. A server that names other addresses is wrong or broken into.
  if (!same(chain.contract.address, CONTRACT) || (chain.payout && !same(chain.payout.address, PAYOUT)))
    return (
      <div className="desk-body">
        <p className="desk-lead">Don’t move any money</p>
        <p>The server names another contract or payout wallet than this page knows. Find out why first.</p>
      </div>
    );
  if (!same(address, chain.owner))
    return (
      <div className="desk-body">
        <p className="desk-lead">Take money out</p>
        <p>Only the treasury wallet can do this. Switch to it in your wallet, then sign in here again:</p>
        <code>{chain.owner}</code>
      </div>
    );

  const decimals = asset === "ETH" ? 18 : 6;
  const have = BigInt(asset === "ETH" ? chain.contract.wei : chain.contract.usdgMicro);
  const raw = toUnits(text, decimals);
  const wrong =
    text !== "" && raw === null
      ? "Type an amount like 25 or 0.01, with a dot for decimals."
      : raw !== null && raw > have
        ? "There is less than that in the contract."
        : null;
  const price = ethPriceUsd === null ? null : toUnits(ethPriceUsd, 6);
  const worth =
    raw === null ? 0n : asset === "USDG" ? raw : price === null ? null : (raw * price) / 10n ** 18n;
  // Refilling the payout wallet keeps the money where users can be paid from. Only the treasury takes it away.
  const tooMuch =
    to === "treasury" &&
    raw !== null &&
    (spareMicro === null || worth === null || worth > BigInt(spareMicro));
  const target = to === "treasury" ? chain.owner : PAYOUT;
  const ready = !busy && raw !== null && !wrong && target !== undefined && (!tooMuch || sure);
  const change = () => {
    setSure(false);
    setSays(null);
  };

  async function take(e: SyntheticEvent) {
    e.preventDefault();
    if (!ready || raw === null || !target) return;
    setBusy(true);
    setSays({ text: "Open your wallet and compare what it shows with the lines above." });
    try {
      const wallet = await import("../scripts/wallet");
      const data =
        asset === "ETH"
          ? encodeFunctionData({ abi: receiverAbi, functionName: "withdraw", args: [target, raw] })
          : encodeFunctionData({
              abi: receiverAbi,
              functionName: "withdrawToken",
              args: [USDG, target, raw],
            });
      const tx = await wallet.send(address, { to: CONTRACT, data });
      setText("");
      setSure(false);
      setSays({ text: "Sent. Waiting for the chain…", tx });
      const landed = await wallet.landed(tx);
      setSays(
        landed === false
          ? { text: "The chain refused it. Nothing was moved.", bad: true, tx }
          : { text: landed ? "Done." : "Sent. Look at the transaction to see whether it went through.", tx },
      );
      await done();
    } catch (err) {
      setSays({ text: say(err), bad: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="desk-body" onSubmit={(e) => void take(e)} noValidate>
      <p className="desk-lead">Take money out</p>
      <fieldset className="coin" disabled={busy}>
        <legend>What</legend>
        {(["USDG", "ETH"] as const).map((a) => (
          <label key={a}>
            <input
              type="radio"
              name={`${id}-a`}
              checked={asset === a}
              onChange={() => {
                setAsset(a);
                setText("");
                change();
              }}
            />
            <span>{a}</span>
          </label>
        ))}
      </fieldset>
      <fieldset className="coin" disabled={busy}>
        <legend>Where to</legend>
        <label>
          <input
            type="radio"
            name={`${id}-t`}
            checked={to === "treasury"}
            onChange={() => {
              setTo("treasury");
              change();
            }}
          />
          <span>Treasury</span>
        </label>
        {chain.payout && (
          <label>
            <input
              type="radio"
              name={`${id}-t`}
              checked={to === "payout"}
              onChange={() => {
                setTo("payout");
                change();
              }}
            />
            <span>Payout wallet</span>
          </label>
        )}
      </fieldset>
      <label htmlFor={`${id}-n`}>How much</label>
      <div className="amount">
        <input
          id={`${id}-n`}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0"
          value={text}
          disabled={busy}
          aria-invalid={wrong ? true : undefined}
          aria-describedby={`${id}-h`}
          onChange={(e) => {
            setText(e.target.value);
            change();
          }}
        />
        <span>{asset}</span>
        <button
          type="button"
          className="quiet"
          disabled={busy || have === 0n}
          onClick={() => {
            setText(fromUnits(have, decimals));
            change();
          }}
        >
          All of it
        </button>
      </div>
      <p className="aside" id={`${id}-h`}>
        {wrong ?? `${fromUnits(have, decimals, 6)} ${asset} in the contract.`}
      </p>
      {raw !== null && !wrong && target && (
        <dl className="expect">
          <dt>Your wallet will ask you to</dt>
          <dd>call the payment contract</dd>
          <dt>Amount</dt>
          <dd>
            {fromUnits(raw, decimals)} {asset}
          </dd>
          <dt>To</dt>
          <dd>
            <code>{target}</code>
          </dd>
        </dl>
      )}
      {tooMuch && !wrong && (
        <label className="tick">
          <input type="checkbox" checked={sure} disabled={busy} onChange={(e) => setSure(e.target.checked)} />
          <span>
            Part of this belongs to users
            <small>If they ask for it, I will put it back in the payout wallet.</small>
          </span>
        </label>
      )}
      <button type="submit" className="button" aria-disabled={!ready}>
        {busy ? "Waiting…" : `Take out ${asset}`}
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
    </form>
  );
}

/** Two presses for both answers: money leaves after the first, and a refusal is read by the user. */
function Decide({ w, float, done }: { w: Withdrawal; float: string | null; done: () => Promise<void> }) {
  const id = useId();
  const [step, setStep] = useState<"approve" | "return" | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const back = !busy && reason.trim().length >= 3 && (!w.wasSigned || checked);
  const short = float !== null && BigInt(float) < BigInt(w.amountMicro);

  async function answer(decision: "approve" | "return") {
    if (busy) return;
    setBusy(true);
    setSays(null);
    try {
      await api(`admin/withdrawals/${w.id}/decision`, {
        body: {
          decision,
          reason: decision === "approve" ? "Approved by the owner" : reason.trim(),
          ...(w.wasSigned && decision === "return" ? { checked } : {}),
        },
      });
      setStep(null);
      await done();
    } catch (err) {
      setSays(say(err, DECIDED));
      // Anything else leaves the form open, with the reason that was typed.
      if (err instanceof ApiError && err.code === "already_decided") {
        setStep(null);
        await done();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="verdict">
      <strong>{dollars(w.amountUsd)}</strong>
      <span>
        Asked for {when(w.createdAt)}, to the user’s own wallet
        <br />
        <code>{w.to}</code>
        {w.wasSigned && (
          <>
            <br />A transfer for this was already signed
            {w.attempts > 0 ? ` (${w.attempts} ${w.attempts === 1 ? "try" : "tries"})` : ""}.{" "}
            {w.txHash && (
              <a href={txUrl(w.txHash)} target="_blank" rel="noreferrer">
                Look at it
              </a>
            )}{" "}
            before you answer: the user may have the money.
          </>
        )}
        {w.note && (
          <>
            <br />
            {w.note}
          </>
        )}
        {short && (
          <>
            <br />
            The payout wallet holds less than this. Refill it, or this waits after you approve it.
          </>
        )}
      </span>
      <div className="actions">
        {step === null && (
          <>
            <button type="button" className="button" onClick={() => setStep("approve")}>
              Approve
            </button>
            <button type="button" className="quiet" onClick={() => setStep("return")}>
              Send back
            </button>
          </>
        )}
        {step === "approve" && (
          <>
            <button
              type="button"
              className="button"
              aria-disabled={busy}
              onClick={() => void answer("approve")}
            >
              {busy ? "One moment…" : `Yes, pay ${dollars(w.amountUsd)}`}
            </button>
            <button type="button" className="quiet" disabled={busy} onClick={() => setStep(null)}>
              Not yet
            </button>
          </>
        )}
        {step === "return" && (
          <>
            <label htmlFor={id}>Why? The user reads this.</label>
            <input
              id={id}
              type="text"
              maxLength={200}
              value={reason}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
            />
            {w.wasSigned && (
              <label className="tick">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={busy}
                  onChange={(e) => setChecked(e.target.checked)}
                />
                <span>
                  I looked at the chain<small>The user did not get this money.</small>
                </span>
              </label>
            )}
            <button
              type="button"
              className="button is-second"
              aria-disabled={!back}
              onClick={() => back && void answer("return")}
            >
              {busy ? "One moment…" : "Send it back"}
            </button>
            <button type="button" className="quiet" disabled={busy} onClick={() => setStep(null)}>
              Not yet
            </button>
          </>
        )}
      </div>
      {says && (
        <p className="says" data-bad="true" role="status">
          {says}
        </p>
      )}
    </li>
  );
}

function Judge({ r, done }: { r: Report; done: () => Promise<void> }) {
  const id = useId();
  const found = r.verdict?.candidates?.map((c) => c.address) ?? [];
  const [step, setStep] = useState<"list" | "reject" | null>(null);
  const [targets, setTargets] = useState(r.kind === "tx" ? found.join("\n") : r.target);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);
  const lines = targets.split(/[\s,]+/).filter(Boolean);
  const ready = !busy && reason.trim().length >= 3 && (step !== "list" || lines.length > 0);

  async function answer(decision: "list" | "reject") {
    if (!ready) return;
    setBusy(true);
    setSays(null);
    try {
      await api(`admin/reports/${r.id}/decision`, {
        body: {
          decision,
          reason: reason.trim(),
          ...(decision === "list"
            ? {
                targets: lines.map((value) => ({
                  kind: /^0x[0-9a-f]{40}$/i.test(value) ? "address" : "domain",
                  value,
                })),
              }
            : {}),
        },
      });
      await done();
    } catch (err) {
      setSays(
        say(err, {
          ...DECIDED,
          invalid_target: "One of these is neither an address nor a website. Put one on each line.",
        }),
      );
      if (err instanceof ApiError && err.code === "already_decided") await done();
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="verdict">
      <strong>{KIND[r.kind]}</strong>
      {/* Never a link: this is what somebody reported as a scam. */}
      {r.kind === "tx" ? (
        <a href={txUrl(r.target)} target="_blank" rel="noreferrer">
          <code>{r.target}</code>
        </a>
      ) : (
        <code>{r.target}</code>
      )}
      <span>
        Sent {when(r.createdAt)} by <code>{r.reporter}</code>
      </span>
      {r.note && <span>They wrote: “{r.note}”</span>}
      {r.verdict?.outcome && FACTS[r.verdict.outcome] && (
        <span>
          {FACTS[r.verdict.outcome]} {r.verdict.judge ? OPINION[r.verdict.judge] : ""}
        </span>
      )}
      {(r.verdict?.outflows?.length ?? 0) > 0 && (
        <span>
          Left their wallet to:{" "}
          {[...new Set(r.verdict!.outflows!.map((f) => f.to))].map((a) => (
            <code key={a}>{a} </code>
          ))}
        </span>
      )}
      <div className="actions">
        {step === null ? (
          <>
            <button type="button" className="button" onClick={() => setStep("list")}>
              Put it on the list
            </button>
            <button type="button" className="quiet" onClick={() => setStep("reject")}>
              Turn it down
            </button>
          </>
        ) : (
          <>
            {step === "list" && (
              <>
                <label htmlFor={`${id}-t`}>
                  Addresses or websites to list, one on each line. Never a token, an exchange or a shared
                  contract.
                </label>
                <textarea
                  id={`${id}-t`}
                  className="is-code"
                  rows={Math.min(6, Math.max(2, lines.length))}
                  value={targets}
                  disabled={busy}
                  onChange={(e) => setTargets(e.target.value)}
                />
              </>
            )}
            <label htmlFor={`${id}-r`}>
              {step === "list" ? "Reason. Everyone can read this." : "Why not? This is kept with the report."}
            </label>
            <input
              id={`${id}-r`}
              type="text"
              maxLength={200}
              value={reason}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
            />
            <button
              type="button"
              className={step === "list" ? "button" : "button is-second"}
              aria-disabled={!ready}
              onClick={() => void answer(step)}
            >
              {busy
                ? "One moment…"
                : step === "list"
                  ? `List ${lines.length === 1 ? "it" : `these ${lines.length}`}`
                  : "Turn it down"}
            </button>
            <button type="button" className="quiet" disabled={busy} onClick={() => setStep(null)}>
              Not yet
            </button>
          </>
        )}
      </div>
      {says && (
        <p className="says" data-bad="true" role="status">
          {says}
        </p>
      )}
    </li>
  );
}
