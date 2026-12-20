// Stands between a site and the wallets it can see. Every request that could cost something is held
// until the extension answered; everything else goes straight through.
(() => {
  const WATCHED = new Set([
    "eth_requestAccounts",
    "wallet_requestPermissions",
    "eth_sendTransaction",
    "eth_signTransaction",
    "wallet_sendCalls",
    "eth_signTypedData",
    "eth_signTypedData_v3",
    "eth_signTypedData_v4",
    "personal_sign",
    "eth_sign",
  ]);
  // Connecting does not depend on the network. Everything else does, so it never overlaps with a change of network.
  const ANYWHERE = new Set(["eth_requestAccounts", "wallet_requestPermissions"]);
  const MOVES = new Set(["wallet_switchEthereumChain", "wallet_addEthereumChain"]);
  const held = (method) => WATCHED.has(method) || MOVES.has(method);
  const NAMES = ["ethereum", "okxwallet", "rabby", "coinbaseWalletExtension", "trustwallet"];
  const { parse, stringify } = JSON;
  const { defineProperty, freeze, getOwnPropertyDescriptor } = Object;

  const { port1: port, port2 } = new MessageChannel();
  const waiting = new Map();
  let count = 0;
  port.onmessage = ({ data }) => {
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  };
  window.postMessage("noderune:port", "*", [port2]);

  const refuse = (message) => Object.assign(new Error(message), { code: 4001 });

  /** Runs `work` once everything that was already going on in `before` is over. */
  const signing = new Set();
  const moving = new Set();
  function after(before, among, work) {
    const earlier = [...before];
    const job = (async () => {
      await Promise.allSettled(earlier);
      return work();
    })();
    among.add(job);
    const over = () => void among.delete(job);
    job.then(over, over);
    return job;
  }
  const chainOf = (real) => real.request({ method: "eth_chainId" }).catch(() => null);

  async function guarded(real, method, params) {
    const plain = () => real.request(params === undefined ? { method } : { method, params });
    if (MOVES.has(method)) return after(signing, moving, plain);
    if (!WATCHED.has(method)) return plain();
    // What was checked is what the wallet gets: a copy, taken now, that the site can no longer change.
    const text = params === undefined ? undefined : stringify(params);
    if (ANYWHERE.has(method)) return checked(real, method, text);
    return after(moving, signing, () => checked(real, method, text));
  }

  async function checked(real, method, text) {
    const chainId = await chainOf(real);
    const id = ++count;
    const answer = await new Promise((resolve) => {
      waiting.set(id, resolve);
      port.postMessage({ id, request: { method, params: text && parse(text), chainId } });
    });
    if (answer.lost) throw refuse("Noderune was updated or switched off. Reload this page and try again.");
    if (!answer.go) throw refuse("You stopped this request after a warning from Noderune.");
    if (!ANYWHERE.has(method) && (await chainOf(real)) !== chainId)
      throw refuse("The network changed while Noderune was checking. Try again.");
    return real.request(text === undefined ? { method } : { method, params: parse(text) });
  }

  /** The three ways into a wallet, all through the check. */
  function doors(real) {
    const request = (args) => guarded(real, args?.method, args?.params);
    const answerTo = (payload) =>
      request(payload).then((result) => ({ id: payload.id, jsonrpc: "2.0", result }));
    const sendAsync = (payload, callback) => {
      const work = Array.isArray(payload) ? Promise.all(payload.map(answerTo)) : answerTo(payload);
      work.then(
        (r) => callback(null, r),
        (e) => callback(e, null),
      );
    };
    const send = (first, second) => {
      if (typeof first === "string") return request({ method: first, params: second });
      if (typeof second === "function") return sendAsync(first, second);
      return held(first?.method) ? answerTo(first) : real.send(first);
    };
    return { request, send, sendAsync };
  }

  const wrapped = new WeakMap();
  const ours = new WeakSet();
  function wrap(real) {
    if (!real || typeof real !== "object" || typeof real.request !== "function" || ours.has(real))
      return real;
    if (wrapped.has(real)) return wrapped.get(real);
    const own = doors(real);
    const bound = new Map();
    const stand = new Proxy(
      {},
      {
        get(_t, key) {
          if (Object.hasOwn(own, key) && typeof real[key] === "function") return own[key];
          const value = real[key];
          if (key === "providers" && Array.isArray(value)) return value.map(wrap);
          if (typeof value !== "function") return value;
          if (bound.get(key)?.value !== value) bound.set(key, { value, call: value.bind(real) });
          return bound.get(key).call;
        },
        set(_t, key, value) {
          real[key] = value;
          return true;
        },
        has: (_t, key) => key in real,
        ownKeys: () => Reflect.ownKeys(real),
        getOwnPropertyDescriptor(_t, key) {
          const d = getOwnPropertyDescriptor(real, key);
          return d && { configurable: true, enumerable: d.enumerable, writable: true, value: stand[key] };
        },
        getPrototypeOf: () => Object.getPrototypeOf(real),
      },
    );
    wrapped.set(real, stand);
    ours.add(stand);
    return stand;
  }

  // Wallets that announce themselves (EIP-6963): sites only ever hear our copy of the announcement.
  const said = new WeakSet();
  addEventListener(
    "eip6963:announceProvider",
    (e) => {
      if (said.has(e) || !e.detail?.provider) return;
      e.stopImmediatePropagation();
      const copy = new CustomEvent("eip6963:announceProvider", {
        detail: freeze({ info: e.detail.info, provider: wrap(e.detail.provider) }),
      });
      said.add(copy);
      dispatchEvent(copy);
    },
    true,
  );

  // Wallets that put themselves on the window.
  function watch(name) {
    let real = window[name];
    try {
      defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: () => wrap(real),
        set: (v) => void (real = v),
      });
    } catch {
      // The wallet fixed its place first; settle() deals with that.
    }
  }
  const tried = new WeakSet();
  function settle() {
    for (const name of NAMES) {
      const now = window[name];
      if (!now || ours.has(now) || typeof now.request !== "function") continue;
      const d = getOwnPropertyDescriptor(window, name);
      if (d?.configurable) watch(name);
      if (ours.has(window[name])) continue;
      // It can't be replaced, so its own functions are.
      if (tried.has(now)) continue;
      tried.add(now);
      const ways = ["request", "send", "sendAsync"].filter((way) => typeof now[way] === "function");
      const own = doors(Object.fromEntries(ways.map((way) => [way, now[way].bind(now)])));
      try {
        for (const way of ways) now[way] = own[way];
      } catch {
        // A frozen wallet object. Nothing in the page can stand in front of it.
      }
      if (ways.every((way) => now[way] === own[way])) ours.add(now);
    }
  }
  // A name no wallet has taken yet still reads as undefined, which is what sites look at.
  NAMES.forEach(watch);
  addEventListener("ethereum#initialized", settle, true);
  addEventListener("DOMContentLoaded", settle, true);
  addEventListener("load", settle, true);
})();
