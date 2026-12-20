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

  async function guarded(real, method, params) {
    if (!WATCHED.has(method)) return real.request(params === undefined ? { method } : { method, params });
    // What was checked is what the wallet gets: a copy the site can no longer change.
    const text = params === undefined ? undefined : stringify(params);
    const chainId = await real.request({ method: "eth_chainId" }).catch(() => null);
    const id = ++count;
    const answer = await new Promise((resolve) => {
      waiting.set(id, resolve);
      port.postMessage({ id, request: { method, params: text && parse(text), chainId } });
    });
    if (answer.lost) throw refuse("Noderune was updated or switched off. Reload this page and try again.");
    if (!answer.go) throw refuse("You stopped this request after a warning from Noderune.");
    return real.request(text === undefined ? { method } : { method, params: parse(text) });
  }

  const wrapped = new WeakMap();
  const ours = new WeakSet();
  function wrap(real) {
    if (!real || typeof real !== "object" || typeof real.request !== "function" || ours.has(real))
      return real;
    if (wrapped.has(real)) return wrapped.get(real);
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
      return WATCHED.has(first?.method) ? answerTo(first) : real.send(first);
    };
    const own = { request, send, sendAsync };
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
  function settle() {
    for (const name of NAMES) {
      const now = window[name];
      if (!now || ours.has(now) || typeof now.request !== "function") continue;
      const d = getOwnPropertyDescriptor(window, name);
      if (d?.configurable) watch(name);
      if (ours.has(window[name])) continue;
      // It can't be replaced, so its own request function is.
      const real = { request: now.request.bind(now) };
      try {
        now.request = (args) => guarded(real, args?.method, args?.params);
        if (now.request !== real.request) ours.add(now);
      } catch {
        // A frozen wallet object: the guide says which wallets were tried.
      }
    }
  }
  // A name no wallet has taken yet still reads as undefined, which is what sites look at.
  NAMES.forEach(watch);
  addEventListener("ethereum#initialized", settle, true);
  addEventListener("DOMContentLoaded", settle, true);
  addEventListener("load", settle, true);
})();
