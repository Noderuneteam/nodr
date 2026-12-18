import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { getAddress, isAddress, type Hex } from "viem";
import {
  announceCalldata,
  computeStealthPrivateKey,
  ERC5564_ANNOUNCER,
  ERC6538_REGISTRY,
  formatMetaAddress,
  generateStealthAddress,
  generateStealthKeys,
  isMyAnnouncement,
  parseMetaAddress,
  parseMetadata,
  registerKeysCalldata,
  stealthKeysFromPrivate,
  type DeliveredAsset,
  type GeneratedStealthAddress,
  type StealthKeys,
} from "../../../packages/privacy/src/stealth";
import { USDG } from "../lib/chain";
import { KeyFileError, MIN_PASSWORD, openKeys, sealKeys } from "../lib/keyfile";
import { fromUnits, toUnits } from "../lib/money";
import { api, say, useAccount } from "../lib/session";
import { connectOrSignIn } from "../scripts/account";

const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;
const oops = (err: unknown) => (err instanceof KeyFileError ? err.message : say(err));

/** Real keys, real payments. Nothing on the "get paid" side ever leaves the page. */
export default function StealthKit() {
  const [tab, setTab] = useState<"get" | "pay">("get");
  return (
    <div className="bench is-one">
      <div className="switch" role="group" aria-label="What do you want to do">
        <button type="button" aria-pressed={tab === "get"} onClick={() => setTab("get")}>
          Get paid
        </button>
        <button type="button" aria-pressed={tab === "pay"} onClick={() => setTab("pay")}>
          Pay someone
        </button>
      </div>
      {/* Both stay in the page: switching must not throw away keys or a half-finished payment. */}
      <div hidden={tab !== "get"}>
        <GetPaid />
      </div>
      <div hidden={tab !== "pay"}>
        <Pay />
      </div>
    </div>
  );
}

function useCopy(): [string | null, (what: string, text: string) => void] {
  const [copied, set] = useState<string | null>(null);
  return [
    copied,
    (what, text) => {
      void navigator.clipboard.writeText(text).then(
        () => {
          set(what);
          setTimeout(() => set((c) => (c === what ? null : c)), 2000);
        },
        () => set(null),
      );
    },
  ];
}

function GetPaid() {
  const [made, setMade] = useState<{ keys: StealthKeys; code: string } | null>(null);
  /** Set once a saved file has been opened: only then is the code shown. */
  const [keys, setKeys] = useState<StealthKeys | null>(null);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [step, setStep] = useState<"start" | "save" | "open">("start");
  const [busy, setBusy] = useState(false);
  const [says, setSays] = useState<string | null>(null);

  const go = (s: typeof step) => {
    setStep(s);
    // Back at the start, any key file may be opened, and a new one gets new keys.
    if (s === "start") setMade(null);
    setSays(null);
    setPassword("");
    setAgain("");
    setFile(null);
  };
  const save = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    if (password.length < MIN_PASSWORD)
      return setSays(`Use at least ${MIN_PASSWORD} characters. A short sentence works well.`);
    if (password !== again) return setSays("The two passwords are not the same.");
    setBusy(true);
    try {
      const fresh = made?.keys ?? generateStealthKeys();
      const code = formatMetaAddress(fresh);
      const text = await sealKeys(fresh, code, password);
      const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      const a = Object.assign(document.createElement("a"), {
        href: url,
        download: `stealth-keys-${code.slice(-6)}.json`,
      });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setMade({ keys: fresh, code });
      go("open");
    } catch (err) {
      setSays(oops(err));
    } finally {
      setBusy(false);
    }
  };
  const open = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!file) return setSays("Choose your key file first.");
    setBusy(true);
    setSays(null);
    try {
      if (file.size > 20_000) throw new KeyFileError("This is not a key file from here.");
      const back = await openKeys(await file.text(), password);
      const whole = stealthKeysFromPrivate(back.spending, back.viewing);
      if (formatMetaAddress(whole) !== back.code)
        throw new KeyFileError("This key file was changed or is damaged.");
      if (made && made.code !== back.code)
        throw new KeyFileError("That’s an older key file. Choose the one you just saved.");
      setKeys(whole);
      setMade(null);
      setPassword("");
    } catch (err) {
      setSays(oops(err));
    } finally {
      setBusy(false);
    }
  };

  if (keys)
    return (
      <Opened
        keys={keys}
        close={() => {
          setKeys(null);
          go("start");
        }}
      />
    );
  if (step === "start")
    return (
      <div className="steps">
        <p className="desk-lead">
          Your code is made in this browser. You keep the keys, in a file only you can open.
        </p>
        <div className="actions">
          <button type="button" className="button" onClick={() => go("save")}>
            Make my code
          </button>
          <button type="button" className="quiet" onClick={() => go("open")}>
            I already have a key file
          </button>
        </div>
        <p className="aside">
          No account and no sign-in. We never see the keys, so we can’t restore them either.
        </p>
      </div>
    );
  if (step === "save")
    return (
      <form className="steps" onSubmit={save}>
        <p className="desk-lead">First, choose a password for your key file</p>
        <label htmlFor="sk-p1">Password, at least {MIN_PASSWORD} characters</label>
        <input
          id="sk-p1"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setSays(null);
          }}
        />
        <label htmlFor="sk-p2">The same password again</label>
        <input
          id="sk-p2"
          type="password"
          autoComplete="new-password"
          value={again}
          onChange={(e) => {
            setAgain(e.target.value);
            setSays(null);
          }}
        />
        <p>
          Lose the file or the password, and the money sent to your code is gone for good. Keep the file in
          two places.
        </p>
        <div className="actions">
          <button type="submit" className="button" aria-disabled={busy}>
            {busy ? "Locking it…" : "Save my key file"}
          </button>
          <button type="button" className="quiet" onClick={() => go("start")}>
            Back
          </button>
        </div>
        <p className="says" role="status" data-bad="true">
          {says}
        </p>
      </form>
    );
  return (
    <form className="steps" onSubmit={open}>
      <p className="desk-lead">{made ? "Now open the file you just saved" : "Open your key file"}</p>
      {made && (
        <p>
          This proves that the file and the password work, before anyone pays you. Your code appears right
          after.
        </p>
      )}
      <label htmlFor="sk-file">Key file</label>
      <input
        id="sk-file"
        type="file"
        accept=".json,application/json"
        onChange={(e) => {
          setFile(e.target.files?.[0] ?? null);
          setSays(null);
        }}
      />
      <label htmlFor="sk-p3">Its password</label>
      <input
        id="sk-p3"
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => {
          setPassword(e.target.value);
          setSays(null);
        }}
      />
      <div className="actions">
        <button type="submit" className="button" aria-disabled={busy}>
          {busy ? "Opening it…" : "Open it"}
        </button>
        {made ? (
          <button type="button" className="quiet" onClick={() => go("save")}>
            Save it again
          </button>
        ) : (
          <button type="button" className="quiet" onClick={() => go("start")}>
            Back
          </button>
        )}
      </div>
      <p className="says" role="status" data-bad="true">
        {says}
      </p>
    </form>
  );
}

interface Note {
  id: string;
  blockNumber: string;
  schemeId: string;
  stealthAddress: string;
  ephemeralPubKey: string;
  metadata: string;
}
interface Found {
  id: string;
  address: Hex;
  ephemeral: Hex;
  viewTag: number;
  asset: DeliveredAsset | null;
}
const claim = (a: DeliveredAsset | null) =>
  a === null
    ? "The note doesn’t say how much"
    : a.kind === "native"
      ? `The note says ${fromUnits(a.amount, 18, 6)} ETH`
      : a.token === USDG
        ? `The note says ${fromUnits(a.amount, 6, 2)} USDG`
        : `The note names another token, ${short(a.token)}`;

function Opened({ keys, close }: { keys: StealthKeys; close: () => void }) {
  const account = useAccount();
  const code = formatMetaAddress(keys);
  const [copied, copy] = useCopy();
  const [found, setFound] = useState<Found[]>([]);
  const [read, setRead] = useState(0);
  const [state, setState] = useState<"idle" | "looking" | "done">("idle");
  const [says, setSays] = useState<string | null>(null);
  const [pub, setPub] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const after = useRef("0");
  const stop = useRef(false);
  useEffect(() => {
    stop.current = false;
    return () => void (stop.current = true);
  }, []);

  const look = async () => {
    if (state === "looking") return;
    setState("looking");
    setSays(null);
    try {
      for (let more = true; more && !stop.current;) {
        const page = await api<{ announcements: Note[]; next: string | null }>(
          `privacy/stealth/announcements?after=${after.current}&limit=1000`,
          { anonymous: true },
        );
        for (let i = 0; i < page.announcements.length; i += 50) {
          const mine = page.announcements.slice(i, i + 50).flatMap((n): Found[] => {
            // Anyone can write a note, so a broken one must never stop the search.
            try {
              const note = n.schemeId === "1" ? parseMetadata(n.metadata as Hex) : null;
              if (
                !note ||
                !isMyAnnouncement(
                  {
                    stealthAddress: n.stealthAddress as Hex,
                    ephemeralPublicKey: n.ephemeralPubKey as Hex,
                    viewTag: note.viewTag,
                  },
                  keys,
                )
              )
                return [];
              return [
                {
                  id: n.id,
                  address: getAddress(n.stealthAddress),
                  ephemeral: n.ephemeralPubKey as Hex,
                  viewTag: note.viewTag,
                  asset: note.asset,
                },
              ];
            } catch {
              return [];
            }
          });
          if (stop.current) return;
          // One address can be announced twice; it is still one address.
          if (mine.length)
            setFound((f) => [
              ...mine.filter(
                (m, k) =>
                  !f.some((x) => x.address === m.address) &&
                  mine.findIndex((x) => x.address === m.address) === k,
              ),
              ...f,
            ]);
          // Lets the page breathe between batches.
          await new Promise((r) => setTimeout(r));
        }
        const last = page.announcements.at(-1);
        if (last) after.current = last.id;
        setRead((n) => n + page.announcements.length);
        more = page.next !== null;
      }
      setState("done");
    } catch (err) {
      setSays(say(err));
      setState("idle");
    }
  };
  const publish = async () => {
    if (publishing) return;
    if (!account.address) return connectOrSignIn();
    setPublishing(true);
    setPub("Confirm it in your wallet…");
    try {
      const w = await import("../scripts/wallet");
      await w.send(account.address, { to: ERC6538_REGISTRY, data: registerKeysCalldata(keys) });
      setPub(
        "Sent. In a minute, people can pay your wallet address here and the money still lands at a fresh one.",
      );
    } catch (err) {
      setPub(say(err));
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="steps">
      <p className="desk-lead">This is your code. Share it instead of your address.</p>
      <code className="codebox" translate="no">
        {code}
      </code>
      <div className="actions">
        <button type="button" className="button" onClick={() => copy("code", code)}>
          {copied === "code" ? "Copied" : "Copy my code"}
        </button>
        <button type="button" className="quiet" onClick={close}>
          Close the keys
        </button>
      </div>
      <section className="steps-part">
        <h3>Find what’s yours</h3>
        <p>
          Your browser reads every public payment note on the chain and keeps the ones your keys fit. We send
          everyone the same list, so we don’t learn which are yours.
        </p>
        <button type="button" className="button is-second" aria-disabled={state === "looking"} onClick={look}>
          {state === "looking"
            ? `Reading, ${read.toLocaleString("en-US")} so far…`
            : state === "done"
              ? "Look again"
              : "Find my payments"}
        </button>
        <p className="says" role="status" data-bad={says !== null}>
          {says ??
            (state !== "done"
              ? ""
              : found.length === 0
                ? `Nothing for you among ${read.toLocaleString("en-US")} notes. A new payment takes about 15 minutes to show up.`
                : `${found.length} of ${read.toLocaleString("en-US")} notes ${found.length === 1 ? "is" : "are"} yours.`)}
        </p>
        {found.length > 0 && (
          <>
            <ul className="rows">
              {found.map((f) => (
                <li key={f.address}>
                  <code>{f.address}</code>
                  <strong>{claim(f.asset)}</strong>
                  <span className="actions">
                    <button type="button" className="quiet" onClick={() => copy(`a${f.id}`, f.address)}>
                      {copied === `a${f.id}` ? "Copied" : "Copy the address"}
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      onClick={() =>
                        copy(
                          `k${f.id}`,
                          computeStealthPrivateKey(
                            {
                              stealthAddress: f.address,
                              ephemeralPublicKey: f.ephemeral,
                              viewTag: f.viewTag,
                            },
                            keys,
                          ),
                        )
                      }
                    >
                      {copied === `k${f.id}`
                        ? "Copied. Paste it only into your wallet"
                        : "Copy its private key"}
                    </button>
                  </span>
                </li>
              ))}
            </ul>
            <p className="aside">
              Anyone can write a note, even without paying. Look at the balance in your wallet before you hand
              anything over. To spend, import the private key into your wallet. Moving USDG also needs a
              little ETH at that address, and <a href="/docs/stealth">where that ETH comes from matters</a>.
            </p>
          </>
        )}
      </section>
      <details className="byhand">
        <summary>Let people use your wallet address instead</summary>
        <p>
          You can publish the code on Robinhood Chain under your wallet address. Payers then type your
          address, and the money goes to a fresh one each time. It shows the world that your wallet uses
          stealth payments, but not which ones are yours.
        </p>
        <button type="button" className="button is-second" aria-disabled={publishing} onClick={publish}>
          {account.address ? `Publish it for ${short(account.address)}` : "Connect wallet"}
        </button>
        <p className="says" role="status">
          {pub}
        </p>
      </details>
    </div>
  );
}

type Phase = "fill" | "note" | "noted" | "pay" | "paid";

function Pay() {
  const account = useAccount();
  const [to, setTo] = useState("");
  const [asset, setAsset] = useState<"USDG" | "ETH">("USDG");
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>("fill");
  const [order, setOrder] = useState<{
    g: GeneratedStealthAddress;
    asset: "USDG" | "ETH";
    raw: bigint;
    note: Hex;
    seen: boolean;
  } | null>(null);
  const [looking, setLooking] = useState(false);
  /** The wallet gave no clear answer to the payment, so it may already be out. */
  const [unsure, setUnsure] = useState(false);
  const [says, setSays] = useState<{ text: string; bad?: boolean } | null>(null);
  const busy = phase === "note" || phase === "pay";

  const resolve = async (): Promise<string> => {
    const s = to.trim();
    if (isAddress(s, { strict: false })) {
      const r = await api<{ metaAddress: string | null }>(`privacy/stealth/meta/${s}`, { anonymous: true });
      if (!r.metaAddress)
        throw new KeyFileError(
          "This wallet has not published a code. Ask them for theirs: it starts with st:eth:",
        );
      return r.metaAddress;
    }
    try {
      parseMetaAddress(s);
      return s;
    } catch {
      throw new KeyFileError(
        "That isn’t a stealth code. It starts with st:eth: and is about 140 characters long.",
      );
    }
  };
  const start = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!account.address) return connectOrSignIn();
    const raw = toUnits(text, asset === "ETH" ? 18 : 6);
    if (!to.trim()) return setSays({ text: "Paste their code first.", bad: true });
    if (raw === null) return setSays({ text: "Type an amount, like 25 or 0.01.", bad: true });
    setPhase("note");
    setSays({ text: "Publishing the note. Confirm it in your wallet; it only costs the network fee." });
    try {
      const g = generateStealthAddress(await resolve());
      const w = await import("../scripts/wallet");
      const hash = await w.send(account.address, {
        to: ERC5564_ANNOUNCER,
        data: announceCalldata(
          g,
          asset === "ETH" ? { kind: "native", amount: raw } : { kind: "erc20", token: USDG, amount: raw },
        ),
      });
      setOrder({ g, asset, raw, note: hash, seen: false });
      setSays({ text: "Waiting until the note is on the chain…" });
      const ok = await w.landed(hash);
      if (ok === false)
        throw new KeyFileError("The note failed on the chain, so nothing was paid. Try again.");
      setOrder({ g, asset, raw, note: hash, seen: ok === true });
      setPhase("noted");
      setSays(null);
    } catch (err) {
      setOrder(null);
      setPhase("fill");
      setSays({ text: oops(err), bad: true });
    }
  };
  const lookAgain = async () => {
    if (!order || looking) return;
    setLooking(true);
    const ok = await import("../scripts/wallet").then((w) => w.landed(order.note)).catch(() => null);
    setLooking(false);
    if (ok) return setOrder({ ...order, seen: true });
    if (ok === null) return setSays({ text: "Still nothing to see.", bad: true });
    setOrder(null);
    setPhase("fill");
    setSays({ text: "The note failed on the chain, so nothing was paid. Try again.", bad: true });
  };
  const pay = async () => {
    if (!order || busy) return;
    if (!account.address) return connectOrSignIn();
    setPhase("pay");
    setUnsure(false);
    setSays({ text: "Confirm the payment in your wallet…" });
    try {
      const w = await import("../scripts/wallet");
      const to = order.g.stealthAddress;
      await (order.asset === "ETH"
        ? w.send(account.address, { to, value: order.raw })
        : w.sendToken(account.address, { token: USDG, to, value: order.raw }));
      setPhase("paid");
      setSays(null);
    } catch (err) {
      setPhase("noted");
      setUnsure((err as { unsure?: unknown }).unsure === true);
      setSays({ text: say(err), bad: true });
    }
  };
  const sum = order && `${fromUnits(order.raw, order.asset === "ETH" ? 18 : 6)} ${order.asset}`;

  if (order && phase === "paid")
    return (
      <div className="steps">
        <p className="desk-lead">You sent {sum}. Only they can find it and spend it.</p>
        <p>
          It went to <code>{order.g.stealthAddress}</code>. Their browser can spot it in about 15 minutes.
        </p>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            setOrder(null);
            setPhase("fill");
            setText("");
            setTo("");
          }}
        >
          Pay someone else
        </button>
      </div>
    );
  if (order && phase === "noted" && !order.seen)
    return (
      <div className="steps">
        <p className="desk-lead">Don’t pay yet. We can’t see your note on the chain.</p>
        <p>
          Without it, they can’t find the money. Open your wallet’s history and check that the last
          transaction went through.
        </p>
        <div className="actions">
          <button type="button" className="button" aria-disabled={looking} onClick={lookAgain}>
            {looking ? "Looking…" : "Look again"}
          </button>
          <button
            type="button"
            className="quiet"
            disabled={looking}
            onClick={() => setOrder({ ...order, seen: true })}
          >
            My wallet says it went through
          </button>
          <button
            type="button"
            className="quiet"
            disabled={looking}
            onClick={() => {
              setOrder(null);
              setPhase("fill");
              setSays(null);
            }}
          >
            Don’t pay
          </button>
        </div>
        <p className="says" role="status" data-bad={says?.bad}>
          {says?.text}
        </p>
      </div>
    );
  if (order && phase === "noted" && unsure)
    return (
      <div className="steps">
        <p className="desk-lead">Did the {sum} go out? Your wallet didn’t say.</p>
        <p>
          Open its history and look for a payment to <code>{order.g.stealthAddress}</code>. Sending it twice
          would pay them twice.
        </p>
        <div className="actions">
          <button
            type="button"
            className="button"
            onClick={() => {
              setUnsure(false);
              setPhase("paid");
              setSays(null);
            }}
          >
            It’s there, I’m done
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setUnsure(false);
              setSays(null);
            }}
          >
            It isn’t there
          </button>
        </div>
      </div>
    );
  if (order && (phase === "noted" || phase === "pay"))
    return (
      <div className="steps">
        <p className="desk-lead">The note is out. Now send the money.</p>
        <dl className="expect">
          <dt>Amount</dt>
          <dd>{sum}</dd>
          <dt>To a fresh address</dt>
          <dd>
            <code>{order.g.stealthAddress}</code>
          </dd>
        </dl>
        <div className="actions">
          <button type="button" className="button" aria-disabled={busy} onClick={pay}>
            {phase === "pay"
              ? "Waiting for your wallet…"
              : account.address
                ? `Send ${sum}`
                : "Connect wallet"}
          </button>
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() => {
              setOrder(null);
              setPhase("fill");
              setSays(null);
            }}
          >
            Don’t pay
          </button>
        </div>
        <p className="says" role="status" data-bad={says?.bad}>
          {says?.text}
        </p>
      </div>
    );
  return (
    <form className="steps" onSubmit={start}>
      <label htmlFor="sp-to">Their code, or their wallet address if they published one</label>
      <input
        id="sp-to"
        value={to}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        placeholder="st:eth:0x…"
        disabled={busy}
        onChange={(e) => {
          setTo(e.target.value);
          setSays(null);
        }}
      />
      <fieldset className="coin">
        <legend>Pay with</legend>
        {(["USDG", "ETH"] as const).map((a) => (
          <label key={a}>
            <input
              type="radio"
              name="sp-asset"
              checked={asset === a}
              disabled={busy}
              onChange={() => {
                setAsset(a);
                setSays(null);
              }}
            />
            {a}
          </label>
        ))}
      </fieldset>
      <label htmlFor="sp-amount">Amount</label>
      <div className="amount">
        <input
          id="sp-amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder={asset === "ETH" ? "0.01" : "25"}
          value={text}
          disabled={busy}
          onChange={(e) => {
            setText(e.target.value);
            setSays(null);
          }}
        />
        <span>{asset}</span>
      </div>
      <button type="submit" className="button" aria-disabled={busy}>
        {!account.address
          ? "Connect wallet"
          : phase === "note"
            ? "Publishing the note…"
            : "Publish the note, then pay"}
      </button>
      <p className="aside">
        Your wallet asks twice: once for the public note that lets them find the money, once for the payment.
        Your own address and the amount stay visible on the chain.
      </p>
      <p className="says" role="status" data-bad={says?.bad}>
        {says?.text}
      </p>
    </form>
  );
}
