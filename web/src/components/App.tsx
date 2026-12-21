import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { dollars, span } from "../lib/money";
import { useRentals, type Rentals } from "../lib/rentals";
import { useAccount } from "../lib/session";
import { GITHUB, X } from "../lib/site";
import { offerName } from "../scripts/live";
import Disks from "./Disks";
import Gate from "./Gate";
import Order from "./Order";
import { PastRentals, RunningMachine } from "./Rent";
import "../styles/app.css";

const AgentWallet = lazy(() => import("./AgentWallet"));
const ApiKeys = lazy(() => import("./ApiKeys"));
const Nodr = lazy(() => import("./Nodr"));
const Balance = lazy(() => import("./Balance"));
const Checker = lazy(() => import("./Checker"));
const YourChecks = lazy(() => import("./YourChecks"));

/** Every place in the app, in the order of the menu. The address is /app#<id>. */
const MENU = [
  { name: null, items: [{ id: "home", label: "Home" }] },
  {
    name: "Machines",
    items: [
      { id: "gpus", label: "Rent a GPU" },
      { id: "boxes", label: "Rent a small machine" },
      { id: "machine", label: "Your machine" },
      { id: "disks", label: "Disks" },
    ],
  },
  {
    name: "Agents",
    items: [
      { id: "wallet", label: "Agent wallet" },
      { id: "keys", label: "Keys" },
    ],
  },
  {
    name: "Safety",
    items: [
      { id: "check", label: "Check a request" },
      { id: "checks", label: "Your checks" },
    ],
  },
  {
    name: "Money",
    items: [
      { id: "balance", label: "Balance" },
      { id: "nodr", label: "$NODR" },
    ],
  },
] as const;
type Place = (typeof MENU)[number]["items"][number]["id"];
const PLACES = MENU.flatMap((g) => g.items.map((i) => i.id as Place));

/** "#gpus/comfyui" is the GPU page with ComfyUI chosen. */
function placeOf(hash: string): { place: Place; detail: string | undefined } {
  const [id, detail] = hash.replace(/^#/, "").split("/");
  return { place: PLACES.find((p) => p === id) ?? "home", detail };
}

/** What people come for, in their words. */
const GOALS = [
  { to: "gpus/comfyui", does: "Make images", with: "ComfyUI with an image model, in your browser" },
  {
    to: "gpus/transcribe",
    does: "Turn speech into text",
    with: "Upload audio or video, get text and subtitles",
  },
  {
    to: "gpus/fine-tune",
    does: "Train a model on your examples",
    with: "Upload questions and answers, get a LoRA",
  },
  {
    to: "gpus/run-script",
    does: "Run a Python script on a GPU",
    with: "Upload it, watch it work, take the results",
  },
  { to: "gpus/local-model", does: "Run an open AI model alone", with: "gpt-oss 20B on a GPU that is yours" },
  { to: "boxes/coding-agents", does: "Keep a coding agent working", with: "A small machine that stays on" },
  { to: "wallet", does: "Let an agent pay", with: "A wallet you own, with limits you set" },
  { to: "check", does: "Check before you sign", with: "Paste an address, a site or a request" },
  { to: "nodr", does: "Put $NODR to use", with: "Pay less for machines, ask the AI more" },
];

export default function App() {
  const [at, setAt] = useState(() => placeOf(""));
  const rentals = useRentals();
  const head = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    const go = () => {
      setAt(placeOf(location.hash));
      moved.current = true;
      scrollTo(0, 0);
    };
    setAt(placeOf(location.hash));
    addEventListener("hashchange", go);
    return () => removeEventListener("hashchange", go);
  }, []);
  // A screen reader follows the click to the new page.
  useEffect(() => {
    if (moved.current) head.current?.focus({ preventScroll: true });
    moved.current = false;
  }, [at]);

  const { place } = at;
  const title = (text: string, lead?: ReactNode) => (
    <header className="app-head">
      <h1 ref={head} tabIndex={-1}>
        {text}
      </h1>
      {lead && <p>{lead}</p>}
    </header>
  );
  return (
    <div className="app-frame">
      <Rail place={place} running={rentals.mine !== undefined} />
      <div className="app-page" key={place}>
        {place === "home" && <Home rentals={rentals} title={title} />}
        {(place === "gpus" || place === "boxes") && (
          <>
            {title(
              place === "gpus" ? "Rent a GPU" : "Rent a small machine",
              place === "gpus"
                ? "By the minute, from your balance. Stop any time and pay for what you used."
                : "For an agent or a script that has to keep running with your laptop closed.",
            )}
            <RentPage
              key={at.detail}
              rentals={rentals}
              kind={place === "gpus" ? "gpu" : "cpu"}
              program={at.detail}
            />
          </>
        )}
        {place === "machine" && (
          <>
            {title("Your machine")}
            <Gate why="Connect the wallet you rented with.">
              <MachinePage rentals={rentals} />
            </Gate>
          </>
        )}
        {place === "disks" && (
          <>
            {title(
              "Disks",
              "A machine is wiped when it stops. A disk is not: your models and files wait on it for the next machine.",
            )}
            <Gate why="Connect a wallet to make a disk.">
              <Loaded rentals={rentals}>
                <Disks rentals={rentals} />
              </Loaded>
            </Gate>
            <p className="aside app-note">
              Our provider stores these files on its servers, and its staff could read them. Don’t keep
              passwords, wallet keys or seed phrases there.
            </p>
          </>
        )}
        <Suspense fallback={<Wait />}>
          {place === "wallet" && (
            <>
              {title("Agent wallet", "Your agent pays from it, inside limits you set. You own it.")}
              <AgentWallet />
            </>
          )}
          {place === "keys" && (
            <>
              {title(
                "Keys",
                "For your own programs and agents: the private AI, and machines if you allow it.",
              )}
              <ApiKeys />
            </>
          )}
          {place === "check" && (
            <>
              {title("Check a request", "Paste what your wallet shows before you sign it.")}
              <Checker />
            </>
          )}
          {place === "checks" && (
            <>
              {title("Your checks", "They are kept in this browser, not on our servers.")}
              <YourChecks />
            </>
          )}
          {place === "nodr" && (
            <>
              {title(
                "$NODR",
                "Every tool works without it. Hold it, and machines cost less and the AI answers more.",
              )}
              <Nodr />
            </>
          )}
          {place === "balance" && (
            <>
              {title("Balance")}
              <Balance />
            </>
          )}
        </Suspense>
      </div>
    </div>
  );
}

function Rail({ place, running }: { place: Place; running: boolean }) {
  const { signedIn, address } = useAccount();
  const [open, setOpen] = useState(false);
  const label = MENU.flatMap((g) => [...g.items]).find((i) => i.id === place)!.label;
  useEffect(() => setOpen(false), [place]);
  return (
    <nav className="rail" aria-label="App">
      <button type="button" className="rail-open" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
      </button>
      <div className="rail-list" data-open={open}>
        {MENU.map((g, n) => (
          <div key={n}>
            {g.name && <p>{g.name}</p>}
            <ul>
              {g.items.map((i) => (
                <li key={i.id}>
                  <a href={`#${i.id}`} aria-current={i.id === place ? "page" : undefined}>
                    {i.label}
                    {i.id === "machine" && running && <span className="rail-on">on</span>}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
        <div className="rail-end">
          <ul>
            <li>
              <a href="/docs">Guides</a>
            </li>
            <li>
              <a href={X} target="_blank" rel="noreferrer">
                Noderune on X
              </a>
            </li>
            <li>
              <a href={GITHUB} target="_blank" rel="noreferrer">
                GitHub
              </a>
            </li>
            {signedIn && address && (
              <li>
                <a href="/account">Your account</a>
              </li>
            )}
          </ul>
        </div>
      </div>
    </nav>
  );
}

const Wait = () => (
  <p className="bench-idle" role="status">
    One moment…
  </p>
);

function Loaded({ rentals, children }: { rentals: Rentals; children: ReactNode }) {
  if (rentals.ready)
    return (
      <>
        {rentals.problem && (
          <p className="says" data-bad="true" role="status">
            This may be out of date. {rentals.problem}
          </p>
        )}
        {children}
      </>
    );
  return rentals.problem ? (
    <div className="app-problem" role="status">
      <p>{rentals.problem}</p>
      <button type="button" className="button" onClick={() => void rentals.read()}>
        Try again
      </button>
    </div>
  ) : (
    <Wait />
  );
}

function Home({
  rentals,
  title,
}: {
  rentals: Rentals;
  title: (text: string, lead?: ReactNode) => ReactNode;
}) {
  const { mine, market, disks } = rentals;
  const account = useAccount();
  const offer = market?.offers.find((o) => o.id === mine?.offerId);
  const unpaid = disks.find(
    (d) => d.status === "ready" && d.paidUntil && Date.parse(d.paidUntil) < Date.now(),
  );
  return (
    <>
      {title("What do you want to do?")}
      {!mine && account.balanceUsd !== null && Number(account.balanceUsd) <= 0 && (
        <a className="app-now" href="#balance">
          <strong>Add money first</strong>
          <span>
            Machines are paid from your balance, in ETH or USDG. What you don’t use you can take out.
          </span>
        </a>
      )}
      {mine && (
        <a className="app-now" href="#machine">
          <strong>
            {mine.status === "running" ? "Your machine is running" : "Your machine is starting or stopping"}
          </strong>
          <span>
            {offer ? offerName(offer) : mine.offerId}, {dollars(mine.pricePerHourUsd.slice(0, -4))} an hour
            {mine.idleStopMinutes ? `, stops after ${span(mine.idleStopMinutes)} without work` : ""}
          </span>
        </a>
      )}
      {unpaid && (
        <a className="app-now" data-bad="true" href="#disks">
          <strong>{unpaid.name} isn’t paid for</strong>
          <span>Add money, or the disk is deleted with everything on it.</span>
        </a>
      )}
      <ul className="goals">
        {GOALS.map((g) => (
          <li key={g.to}>
            <a href={`#${g.to}`}>
              <strong>{g.does}</strong>
              <span>{g.with}</span>
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}

function RentPage({ rentals, kind, program }: { rentals: Rentals; kind: string; program?: string }) {
  const { mine, market, disks, read } = rentals;
  return (
    <Loaded rentals={rentals}>
      {mine && (
        <a className="app-now" href="#machine">
          <strong>You already have a machine</strong>
          <span>One at a time. Stop it before you start another.</span>
        </a>
      )}
      {market?.enabled && market.offers.length > 0 ? (
        <Order
          market={market}
          disks={disks}
          kind={kind}
          program={program}
          places={{ balance: "#balance", nodr: "#nodr" }}
          started={() => {
            void read();
            location.hash = "machine";
          }}
        />
      ) : (
        <p className="bench-idle">No machines can be rented right now. Try again later.</p>
      )}
    </Loaded>
  );
}

function MachinePage({ rentals }: { rentals: Rentals }) {
  const { mine, market } = rentals;
  return (
    <Loaded rentals={rentals}>
      {mine && market ? (
        <RunningMachine key={mine.id} job={mine} rentals={rentals} />
      ) : (
        <div className="app-empty">
          <p className="bench-idle">Nothing is running, so nothing is costing you money.</p>
          <a className="button" href="#gpus">
            Rent a GPU
          </a>
        </div>
      )}
      <PastRentals rentals={rentals} />
    </Loaded>
  );
}
