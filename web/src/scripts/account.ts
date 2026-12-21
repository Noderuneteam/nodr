// The wallet button in the header. Small on purpose: the wallet code itself loads on demand.

import { installed, type Installed } from "./installed";
import { startPicker } from "./picker";

type Wallet = typeof import("./wallet");

const KEY = "wallet";
const SIGNED = "wallet-signed-in";

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string | null) => {
    try {
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch {
      // Private windows may refuse storage; the choice then lasts for this page only.
    }
  },
};

const same = (a: string | null, b: string | null) => a?.toLowerCase() === b?.toLowerCase();
const isAddress = (v: string | null): v is string => /^0x[0-9a-fA-F]{40}$/.test(v ?? "");

/** The wallet connected on this or an earlier page, for tools that can use a public address. */
export const connectedWallet = (): string | null => {
  const v = store.get(KEY);
  return isAddress(v) ? v : null;
};

export interface AccountState {
  address: string | null;
  signedIn: boolean;
  /** "check": an earlier sign-in is being confirmed with the server. */
  busy: "open" | "sign" | "check" | null;
  /** Why the last try to sign in failed. */
  says: string | null;
  /** What can be spent, once it is known. */
  balanceUsd: string | null;
}
export const SIGNED_OUT: AccountState = {
  address: null,
  signedIn: false,
  busy: null,
  says: null,
  balanceUsd: null,
};

// One state for the header and every tool on the page.
let state = SIGNED_OUT;
const listeners = new Set<() => void>();
let next: (() => Promise<void>) | null = null;
let reread: (() => Promise<void>) | null = null;
let ended: (() => void) | null = null;

export const accountState = () => state;
export const onAccount = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
/** The next step: connect a wallet, or sign in with the one that is connected. */
export const connectOrSignIn = () => void next?.();
/** Read the balance in the header again, after money moved. */
export const refreshAccount = () => void reread?.();
/** The API said there is no session any more. */
export const lostSession = () => ended?.();

/** Null when there was no answer in time. */
const ask = (path: string, init?: RequestInit): Promise<Response | null> =>
  fetch(path, { ...init, signal: AbortSignal.timeout(15_000) }).catch(() => null);

export function startAccount(): void {
  const root = document.querySelector<HTMLElement>("#wallet");
  if (!root) return;
  const part = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-wallet="${name}"]`)!;
  const [open, panel, code, note, balance, sign, leave] = [
    part<HTMLButtonElement>("open"),
    part("panel"),
    part("address"),
    part("note"),
    part("balance"),
    part<HTMLButtonElement>("sign"),
    part<HTMLButtonElement>("leave"),
  ];

  // The footer offers the same next step, for someone who has read to the end.
  const foot = document.querySelector<HTMLButtonElement>("#foot-wallet");
  const footNote = document.querySelector<HTMLElement>("#foot-wallet-note");
  foot?.addEventListener("click", () => {
    if (signedIn || busy === "check") location.assign("/account");
    // Something is already open in the wallet. It ends where it was started.
    else if (busy === null) {
      connectOrSignIn();
      toAccount = true;
    }
  });

  /** Signing in from the header or the footer leads to the account page. From a tool it does not: someone is using it. */
  let toAccount = false;

  let address = connectedWallet();
  // What the last page remembered is only a hint: tools open once the server agrees.
  let signedIn = false;
  let busy: AccountState["busy"] = address !== null && same(store.get(SIGNED), address) ? "check" : null;
  let says: string | null = null;
  let money: string | null = null;

  const draw = () => {
    const now: AccountState = { address, signedIn, busy, says, balanceUsd: signedIn ? money : null };
    if (Object.entries(now).some(([k, v]) => state[k as keyof AccountState] !== v)) {
      state = now;
      listeners.forEach((f) => f());
    }
    // Shows the link to the account page in the menu. The first paint is done by a line in the page's head.
    if (address) document.documentElement.dataset["wallet"] = "on";
    else delete document.documentElement.dataset["wallet"];
    root.dataset["state"] = address ? (signedIn || busy === "check" ? "in" : "connected") : "out";
    open.textContent =
      busy === "open"
        ? "Connecting…"
        : address
          ? `${address.slice(0, 6)}…${address.slice(-4)}`
          : "Connect wallet";
    open.setAttribute("aria-disabled", String(busy === "open"));
    if (address) {
      open.setAttribute("popovertarget", panel.id);
      open.setAttribute("aria-label", `Your wallet, ${address}`);
    } else {
      open.removeAttribute("popovertarget");
      open.removeAttribute("aria-label");
      if (panel.matches(":popover-open")) panel.hidePopover();
    }
    code.textContent = address ?? "";
    note.textContent =
      says ??
      (busy === "sign"
        ? "Open your wallet and read the message. It names this site and moves nothing."
        : busy === "check"
          ? "Checking that you’re still signed in…"
          : signedIn
            ? "You’re signed in."
            : "Connected. To sign in, your wallet shows a short text message. It’s free and moves nothing.");
    balance.hidden = !signedIn || money === null;
    part("account").hidden = !signedIn;
    balance.textContent = money === null ? "" : `Balance $${money}`;
    sign.hidden = signedIn || busy === "check";
    sign.textContent = busy === "sign" ? "Waiting for your wallet…" : "Sign in";
    sign.setAttribute("aria-disabled", String(busy === "sign"));
    leave.textContent = signedIn ? "Sign out and disconnect" : "Disconnect";
    if (foot && footNote) {
      foot.textContent =
        busy === "open"
          ? "Connecting…"
          : busy === "sign"
            ? "Waiting for your wallet…"
            : signedIn || busy === "check"
              ? "Your account"
              : address
                ? "Sign in"
                : "Connect wallet";
      foot.setAttribute("aria-disabled", String(busy === "open" || busy === "sign"));
      footNote.textContent =
        says ??
        (address && !signedIn && busy === null
          ? "Your wallet shows a short text message. Signing it is free and moves nothing."
          : "");
    }
  };

  /** Counts every change of who is signed in, so that a late answer about somebody else is dropped. */
  let turn = 0;
  let leaving: Promise<unknown> = Promise.resolve();
  const endSession = async () => {
    turn++;
    signedIn = false;
    money = null;
    store.set(SIGNED, null);
    leaving = ask("/api/v1/auth/logout", { method: "POST" });
    await leaving;
  };

  const become = (next: string | null) => {
    if (same(next, address) && next !== null) return;
    if (next === null && address === null) return;
    // Another account was picked: the old session does not belong to it.
    if (signedIn || busy === "check") void endSession();
    address = next;
    says = null;
    busy = null;
    store.set(KEY, next);
    draw();
    dispatchEvent(new CustomEvent("walletchange", { detail: next }));
  };

  const refresh = async () => {
    const mine = turn;
    const res = await ask("/api/v1/me");
    if (mine !== turn) return;
    const first = busy === "check";
    if (first) busy = null;
    if (!res) {
      if (first) says = "Noderune could not be reached. Check your connection and load the page again.";
      return draw();
    }
    // Always read to the end: an answer left half read keeps the page "loading".
    const body = (await res.json().catch(() => null)) as { address: string; balanceUsd: string } | null;
    if (mine !== turn) return;
    const me = res.ok ? body : null;
    if (me && same(me.address, address)) {
      signedIn = true;
      money = me.balanceUsd;
    } else if (me || res.status === 401) {
      // The session ended, or it belongs to another wallet.
      signedIn = false;
      store.set(SIGNED, null);
    }
    draw();
  };

  /** Set while a tool on the page asked for the wallet: it shows the next step itself. */
  let fromPage = false;
  /** The kit's note of which wallet to pick up on the next page. */
  const remember = (id: string | null) => {
    store.set("noderune.recentConnectorId", id && JSON.stringify(id));
    if (id) store.set(`noderune.${id}.disconnected`, null);
  };

  /** An installed wallet that connected without the kit, until the kit has taken it over. */
  let direct: Installed | null = null;
  let leavingWallet: Promise<unknown> = Promise.resolve();
  let loading: Promise<Wallet> | null = null;
  const wallet = () =>
    (loading ??= import("./wallet").then(
      (w) => {
        w.onWallet((next) => {
          if (direct) return;
          const fresh = next !== null && address === null;
          become(next);
          // Phones open the wallet app only after a tap, so there the button waits for one.
          if (fresh) void welcome(!touch);
        });
        w.onClosed(() => {
          onPhoneList = false;
          // Closed without a wallet. With one, the address follows right behind.
          if (busy !== "open") return;
          busy = null;
          draw();
        });
        return w;
      },
      (err) => {
        loading = null;
        throw err;
      },
    ));
  const early = () => void wallet().catch(() => null);
  let signing: Promise<typeof import("./signin")> | null = null;
  const signin = () =>
    (signing ??= import("./signin").catch((err: unknown) => {
      signing = null;
      throw err;
    }));

  /** The one-time number for the message, asked for as soon as the list opens. */
  let nonce: { at: number; answer: Promise<Response | null> } | null = null;
  const askNonce = () => (nonce = { at: Date.now(), answer: ask("/api/v1/auth/nonce") });
  const takeNonce = () => {
    // Each works once, and one that waited for long may have run out.
    const { answer } = nonce && Date.now() - nonce.at < 120_000 ? nonce : askNonce();
    nonce = null;
    return answer;
  };

  const touch = matchMedia("(pointer: coarse)").matches;
  /** A wallet has just connected. Goes straight on to signing in, which is what people came for. */
  const welcome = async (signToo: boolean) => {
    const inList = direct !== null;
    if (!inList && !fromPage && !panel.matches(":popover-open")) panel.showPopover();
    if (signToo) await signNow();
    picker?.close();
    if (signedIn) return void (!inList && panel.matches(":popover-open") && panel.hidePopover());
    if (address && !fromPage && !panel.matches(":popover-open")) panel.showPopover();
  };

  /** Payments need the kit. It loads once nobody waits for it, and takes the connection over. */
  const handOver = async (from: Installed) => {
    const got = await wallet().then(
      (w) => w.adopt(from.id),
      () => null,
    );
    if (direct !== from || !got) return;
    direct = null;
    become(got);
  };

  /** Counts the tries, so that an answer to a list that was closed since is dropped. */
  let attempt = 0;
  const pick = async (choice: Installed) => {
    const mine = ++attempt;
    busy = "open";
    draw();
    picker?.say(`Open ${choice.name} and approve the connection.`, true);
    const code = signin();
    code.catch(() => null);
    try {
      await leavingWallet;
      const got = await choice.provider.request({ method: "eth_requestAccounts" });
      if (mine !== attempt) return;
      const first: unknown = Array.isArray(got) ? got[0] : null;
      if (typeof first !== "string" || !isAddress(first)) throw new Error("no account");
      const proper = (await code).proper(first);
      if (mine !== attempt) return;
      direct = choice;
      remember(choice.id);
      become(proper);
    } catch (err) {
      if (mine !== attempt) return;
      busy = null;
      draw();
      const why = (err as { code?: unknown } | null)?.code;
      return picker?.say(
        why === 4001
          ? "You declined it in your wallet. Pick it again when you’re ready."
          : why === -32002
            ? `${choice.name} already has a request open. Open it and answer there, then pick it here again.`
            : "That did not work. Check that the wallet is unlocked and try again.",
      );
    }
    picker?.say("One more: sign the short text message. It’s free and moves nothing.", true);
    await welcome(true);
    void handOver(choice);
  };

  let onPhoneList = false;
  const onPhone = async (id: string) => {
    const mine = ++attempt;
    busy = "open";
    draw();
    picker?.say(touch ? "Opening your wallet app…" : "Getting the code to scan…", true);
    try {
      const w = await wallet();
      if (mine !== attempt) return;
      onPhoneList = true;
      picker?.close();
      w.openList(id);
    } catch {
      if (mine !== attempt) return;
      busy = null;
      draw();
      picker?.say("This could not be loaded. Check your connection and try again.");
    }
  };

  // From here on the script opens the list, not the button itself.
  for (const name of ["command", "commandfor"]) open.removeAttribute(name);
  const picker = startPicker({
    pick: (w) => void pick(w),
    phone: (id) => void onPhone(id),
    opened: () => {
      // The few lines for signing in come first, then the kit.
      askNonce();
      signin().then(early, early);
    },
    closed: () => {
      // The kit's own list took over, or a message is waiting to be signed: those go on.
      if (busy !== "open" || onPhoneList) return;
      attempt++;
      busy = null;
      draw();
    },
  });
  if (address) picker?.close();

  const openNow = async () => {
    if (address || busy) return;
    says = null;
    draw();
    picker?.open();
  };
  open.addEventListener("click", () => {
    fromPage = false;
    toAccount = true;
    void openNow();
  });

  const signNow = async () => {
    if (!address || busy) return;
    const who = address;
    busy = "sign";
    says = null;
    draw();
    let failed: string | null = null;
    let accepted: string | null = null;
    try {
      // A logout still under way would end the new session.
      await leaving;
      const s = await signin();
      const signed = () => picker?.close();
      accepted = await s.signIn(
        who,
        takeNonce(),
        direct ? s.askDirectly(direct.provider, who) : (await wallet()).signText(who),
        signed,
      );
    } catch (err) {
      failed =
        err instanceof Error && err.name !== "TypeError" && err.message.length < 90
          ? err.message
          : "Sign-in did not go through. Try again in a moment.";
    }
    // The wallet may have changed while the message was open.
    if (!same(address, who)) {
      if (accepted) await endSession();
      return;
    }
    busy = null;
    says = failed;
    if (accepted) {
      turn++;
      signedIn = true;
      store.set(SIGNED, who);
      if (toAccount && !location.pathname.startsWith("/account")) location.assign("/account");
      else void refresh();
    }
    draw();
  };
  sign.addEventListener("click", () => {
    toAccount = true;
    void signNow();
  });

  next = () => {
    toAccount = false;
    if (address) return signNow();
    fromPage = true;
    return openNow();
  };
  reread = refresh;
  ended = () => {
    if (!signedIn) return;
    turn++;
    signedIn = false;
    money = null;
    store.set(SIGNED, null);
    draw();
  };

  leave.addEventListener("click", () => {
    if (signedIn) void endSession();
    // Only a kit that is there has something to disconnect.
    const kit = loading;
    direct = null;
    remember(null);
    become(null);
    leavingWallet = kit ? kit.then((w) => w.leaveWallet()).catch(() => null) : Promise.resolve();
    open.focus();
  });

  draw();
  if (busy === "check") void refresh();
  const later = () => {
    // With a wallet connected, this picks up an account that was switched or removed since the last page.
    // Without one in this browser, the phone is the way in, and that needs the kit.
    const saving = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true;
    if (!address && (installed().length > 0 || saving)) return;
    if ("requestIdleCallback" in window) requestIdleCallback(early, { timeout: 4000 });
    else setTimeout(early, 1500);
  };
  if (document.readyState === "complete") later();
  else addEventListener("load", later, { once: true });
}
