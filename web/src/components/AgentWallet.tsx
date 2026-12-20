import { useCallback, useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { getAddress, isAddress } from "viem";
import { fromUnits, toUnits, when } from "../lib/money";
import { say, useAccount } from "../lib/session";
import type { AgentWalletState, Limits, Purse } from "../scripts/agent-wallet";
import Gate from "./Gate";

const chain = () => import("../scripts/agent-wallet");
const COIN = { USDG: 6, ETH: 18 } as const;
type Coin = keyof typeof COIN;
const DAYS = [1, 7, 30, 90];

const EXAMPLE = (
  <>
    <p className="finding-word">12.50 USDG in the wallet</p>
    <dl className="expect">
      <dt>Most per payment</dt>
      <dd>5 USDG</dd>
      <dt>Left today</dt>
      <dd>7.50 of 10 USDG</dd>
      <dt>The agent can pay for</dt>
      <dd>6 more days</dd>
    </dl>
  </>
);

export default function AgentWallet() {
  const { address } = useAccount();
  return (
    <Gate
      why="Make the wallet, tell it which agent may pay and how much, then put in only what that agent needs."
      example={EXAMPLE}
    >
      {address && <Desk key={address} owner={address} />}
    </Gate>
  );
}

type Act = (text: string, what: () => Promise<void>) => Promise<boolean>;

function Desk({ owner }: { owner: string }) {
  // undefined: not read yet. null: this person has no agent wallet.
  const [state, setState] = useState<AgentWalletState | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const alive = useRef(true);
  const read = useCallback(async () => {
    const s = await (await chain()).readAgentWallet(owner);
    if (!alive.current) return;
    setState(s);
    setNow(Date.now());
  }, [owner]);
  const firstRead = useCallback(() => {
    read().then(
      () => alive.current && setSays(null),
      () =>
        alive.current &&
        setSays({ text: "The chain could not be read. Check your connection and try again.", bad: true }),
    );
  }, [read]);
  useEffect(() => {
    alive.current = true;
    firstRead();
    return () => void (alive.current = false);
  }, [firstRead]);

  /** One transaction in the visitor's wallet, then a fresh look at the chain. */
  const act: Act = async (text, what) => {
    if (busy) return false;
    setBusy(true);
    setSays({ text: "Your wallet asks you to confirm. After that it takes a few seconds." });
    let problem: string | null = null;
    try {
      await what();
    } catch (err) {
      problem = say(err);
    }
    // The numbers first, then the news: nobody should read "it's in" above the old balance.
    await read().catch(() => undefined);
    setSays(problem === null ? { text } : { text: problem, bad: true });
    setBusy(false);
    return problem === null;
  };

  const status = (
    <p className="says" role="status" data-bad={says?.bad}>
      {says?.text}
    </p>
  );

  if (state === undefined)
    return (
      <div className="bench is-one">
        <p className="bench-idle">{says ? "We couldn’t look up your agent wallet." : "Looking it up…"}</p>
        {status}
        {says && (
          <button type="button" className="button" onClick={firstRead}>
            Try again
          </button>
        )}
      </div>
    );

  if (state === null)
    return (
      <div className="bench is-one">
        <h3>Make your agent wallet</h3>
        <p>
          It’s a contract on Robinhood Chain that belongs to the wallet you’re signed in with. Making it costs
          the network fee only.
        </p>
        <button
          type="button"
          className="button"
          aria-disabled={busy}
          onClick={() =>
            void act("It’s yours. Now choose the agent.", async () =>
              (await chain()).createAgentWallet(owner),
            )
          }
        >
          {busy ? "Making it…" : "Make the wallet"}
        </button>
        {status}
      </div>
    );

  const running = state.agent !== null && state.until > now;
  if (!running || editing)
    return (
      <div className="steps">
        <SetUp
          key={state.wallet}
          owner={owner}
          state={state}
          busy={busy}
          status={status}
          onCancel={running ? () => setEditing(false) : undefined}
          onSave={async (l) => {
            if (
              await act("The agent can pay now.", async () =>
                (await chain()).setUpAgent(owner, state.wallet, l),
              )
            )
              setEditing(false);
          }}
        />
        {!running && (state.usdg.balance > 0n || state.eth.balance > 0n) && (
          <div className="bench is-one">
            <Money owner={owner} state={state} busy={busy} act={act} onlyOut />
          </div>
        )}
      </div>
    );

  return (
    <div className="bench">
      <div className="bench-in">
        <h3>Your agent can pay</h3>
        <dl className="expect">
          {state.usdg.perDay > 0n && <Left name="USDG" purse={state.usdg} />}
          {state.eth.perDay > 0n && <Left name="ETH" purse={state.eth} />}
          <dt>Until</dt>
          <dd>{when(new Date(state.until).toISOString())}</dd>
          <dt>Its ETH for fees</dt>
          <dd>{fromUnits(state.fees, 18, 6)} ETH</dd>
          <dt>The agent</dt>
          <dd>
            <code>{short(state.agent!)}</code>
          </dd>
        </dl>
        {state.fees === 0n && (
          <p className="status-note">
            The agent has no ETH for network fees, so it can’t pay. Change the limits to send it some.
          </p>
        )}
        <p>Run this on the agent’s machine, once:</p>
        <code className="codebox" translate="no">
          wallet use {state.wallet}
        </code>
        <div className="actions">
          <button type="button" className="quiet" disabled={busy} onClick={() => setEditing(true)}>
            Change the limits or the agent
          </button>
          <button
            type="button"
            className="button is-danger"
            aria-disabled={busy}
            onClick={() =>
              void act("Stopped. That agent can’t pay any more.", async () =>
                (await chain()).stopAgent(owner, state.wallet),
              )
            }
          >
            Stop the agent
          </button>
        </div>
      </div>
      <div className="bench-out">
        <Money owner={owner} state={state} busy={busy} act={act} />
        {status}
      </div>
    </div>
  );
}

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

function Left({ name, purse }: { name: Coin; purse: Purse }) {
  const d = COIN[name];
  return (
    <>
      <dt>Left today</dt>
      <dd>
        {fromUnits(purse.left, d)} of {fromUnits(purse.perDay, d)} {name}, at most{" "}
        {fromUnits(purse.perPayment, d)} at once
      </dd>
    </>
  );
}

function Money({
  owner,
  state,
  busy,
  act,
  onlyOut = false,
}: {
  owner: string;
  state: AgentWalletState;
  busy: boolean;
  act: Act;
  onlyOut?: boolean;
}) {
  const [coin, setCoin] = useState<Coin>(
    state.usdg.balance === 0n && state.eth.balance > 0n ? "ETH" : "USDG",
  );
  const [text, setText] = useState("");
  const [wrong, setWrong] = useState<string | null>(null);
  const purse = coin === "USDG" ? state.usdg : state.eth;
  const move = async (way: "in" | "out") => {
    const value = toUnits(text, COIN[coin]);
    if (value === null) return setWrong("Write an amount, like 12.50.");
    if (way === "out" && value > purse.balance) return setWrong("There isn’t that much in it.");
    setWrong(null);
    const done = await act(
      way === "in" ? "It’s in the wallet." : "It’s back in your own wallet.",
      async () => {
        const c = await chain();
        await (way === "in" ? c.addMoney : c.takeOut)(owner, state.wallet, purse.token, value);
      },
    );
    if (done) setText("");
  };
  return (
    <>
      <p className="cost-paid">{fromUnits(state.usdg.balance, 6, 2)} USDG</p>
      <p>
        and {fromUnits(state.eth.balance, 18, 6)} ETH are in the agent wallet. Only you can take them out.
      </p>
      <fieldset className="coin">
        <legend>Currency</legend>
        {(["USDG", "ETH"] as const).map((c) => (
          <label key={c}>
            <input
              type="radio"
              name="aw-coin"
              checked={coin === c}
              onChange={() => {
                setCoin(c);
                setWrong(null);
              }}
            />
            {c}
          </label>
        ))}
      </fieldset>
      <label htmlFor="aw-amount">Amount</label>
      <div className="amount">
        <input
          id="aw-amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder={coin === "USDG" ? "10" : "0.01"}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setWrong(null);
          }}
        />
        <span>{coin}</span>
      </div>
      <div className="actions">
        {!onlyOut && (
          <button type="button" className="button" aria-disabled={busy} onClick={() => void move("in")}>
            Put it in
          </button>
        )}
        <button
          type="button"
          className={onlyOut ? "button" : "button is-second"}
          aria-disabled={busy}
          onClick={() => void move("out")}
        >
          Take it out
        </button>
        {purse.balance > 0n && (
          <button
            type="button"
            className="quiet"
            onClick={() => setText(fromUnits(purse.balance, COIN[coin]))}
          >
            All of it
          </button>
        )}
      </div>
      {wrong && (
        <p className="says" role="status" data-bad="true">
          {wrong}
        </p>
      )}
    </>
  );
}

function SetUp({
  owner,
  state,
  busy,
  status,
  onSave,
  onCancel,
}: {
  owner: string;
  state: AgentWalletState;
  busy: boolean;
  status: ReactNode;
  onSave: (l: Limits) => Promise<void>;
  onCancel: (() => void) | undefined;
}) {
  const first = state.usdg.perDay === 0n && state.eth.perDay === 0n;
  const was = (v: bigint, d: number) => (v === 0n ? "" : fromUnits(v, d));
  const [agent, setAgent] = useState<string>(state.agent ?? "");
  const [days, setDays] = useState(7);
  const [fees, setFees] = useState(state.fees === 0n ? "0.0005" : "");
  const [limit, setLimit] = useState({
    usdgOnce: first ? "5" : was(state.usdg.perPayment, 6),
    usdgDay: first ? "10" : was(state.usdg.perDay, 6),
    ethOnce: was(state.eth.perPayment, 18),
    ethDay: was(state.eth.perDay, 18),
  });
  const [wrong, setWrong] = useState<string | null>(null);
  /** Empty and zero both mean none. Undefined when it is not an amount. */
  const amount = (text: string, d: number): bigint | undefined =>
    /^\s*(0+(\.0*)?)?\s*$/.test(text) ? 0n : (toUnits(text, d) ?? undefined);
  const save = (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    const who = agent.trim();
    if (!isAddress(who)) return setWrong("That isn’t an address, or a letter in it is wrong.");
    const to = getAddress(who);
    if (to === getAddress(owner))
      return setWrong("That’s your own wallet. The agent needs an address of its own, made on its machine.");
    if (to === state.wallet) return setWrong("That’s the agent wallet itself. Put in the agent’s address.");
    const f = amount(fees, 18);
    const usdgOnce = amount(limit.usdgOnce, 6);
    const usdgDay = amount(limit.usdgDay, 6);
    const ethOnce = amount(limit.ethOnce, 18);
    const ethDay = amount(limit.ethDay, 18);
    if (
      f === undefined ||
      usdgOnce === undefined ||
      usdgDay === undefined ||
      ethOnce === undefined ||
      ethDay === undefined
    )
      return setWrong("One of the amounts isn’t a number.");
    if ((usdgOnce === 0n) !== (usdgDay === 0n) || (ethOnce === 0n) !== (ethDay === 0n))
      return setWrong("Set both limits of a currency, or leave both empty.");
    if (usdgOnce > usdgDay || ethOnce > ethDay)
      return setWrong("One payment can’t be more than the whole day.");
    if (usdgDay === 0n && ethDay === 0n)
      return setWrong("Set a limit for USDG or ETH, or the agent can’t pay anything.");
    if (f > 10n ** 16n) return setWrong("That’s a lot of ETH for fees. Send 0.01 or less.");
    setWrong(null);
    void onSave({
      agent: to,
      days,
      fees: f,
      usdg: { perPayment: usdgOnce, perDay: usdgDay },
      eth: { perPayment: ethOnce, perDay: ethDay },
    });
  };
  const field = (id: keyof typeof limit, label: string, coin: Coin) => (
    <div>
      <label htmlFor={`aw-${id}`}>{label}</label>
      <div className="amount">
        <input
          id={`aw-${id}`}
          inputMode="decimal"
          autoComplete="off"
          placeholder="none"
          value={limit[id]}
          onChange={(e) => {
            setLimit({ ...limit, [id]: e.target.value });
            setWrong(null);
          }}
        />
        <span>{coin}</span>
      </div>
    </div>
  );
  return (
    <form className="bench" onSubmit={save} noValidate>
      <div className="bench-in">
        <h3>{first ? "Choose the agent" : "Change what it may do"}</h3>
        <label htmlFor="aw-agent">The agent’s address</label>
        <input
          id="aw-agent"
          className="is-code"
          value={agent}
          spellCheck={false}
          autoComplete="off"
          placeholder="0x…"
          onChange={(e) => {
            setAgent(e.target.value);
            setWrong(null);
          }}
        />
        <p className="aside">
          Run <code>wallet address</code> on its machine to see it.{" "}
          <a href="#machine">Don’t have that yet?</a>
        </p>
        <label htmlFor="aw-days">How long may it pay?</label>
        <select id="aw-days" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {DAYS.map((d) => (
            <option key={d} value={d}>
              {d === 1 ? "1 day" : `${d} days`} from now
            </option>
          ))}
        </select>
        <label htmlFor="aw-fees">ETH for its network fees</label>
        <div className="amount">
          <input
            id="aw-fees"
            inputMode="decimal"
            autoComplete="off"
            placeholder="none"
            value={fees}
            onChange={(e) => {
              setFees(e.target.value);
              setWrong(null);
            }}
          />
          <span>ETH</span>
        </div>
        <p className="aside">This part goes to the agent itself, and you can’t take it back.</p>
      </div>
      <div className="bench-out">
        <div className="limits">
          {field("usdgOnce", "Most per payment", "USDG")}
          {field("usdgDay", "Most per day", "USDG")}
          {field("ethOnce", "Most per payment", "ETH")}
          {field("ethDay", "Most per day", "ETH")}
        </div>
        <p className="aside">
          A day starts at 00:00 UTC. Leave a currency empty and the agent can’t pay in it.
        </p>
        <div className="actions">
          <button type="submit" className="button" aria-disabled={busy}>
            {busy ? "Saving…" : "Let it pay"}
          </button>
          {onCancel && (
            <button type="button" className="quiet" onClick={onCancel}>
              Leave it as it is
            </button>
          )}
        </div>
        {wrong ? (
          <p className="says" role="status" data-bad="true">
            {wrong}
          </p>
        ) : (
          status
        )}
      </div>
    </form>
  );
}
