/** What to check for a wallet request, and how to read the answers. No browser here, so it can be tested alone. */

export const CHAIN_ID = 4663;
const MAX_CALLS = 10;

const ASKS = {
  eth_requestAccounts: "Connect your wallet",
  wallet_requestPermissions: "Connect your wallet",
  eth_sendTransaction: "Send a transaction",
  eth_signTransaction: "Sign a transaction",
  wallet_sendCalls: "Send several transactions at once",
  eth_signTypedData: "Sign a message",
  eth_signTypedData_v3: "Sign a message",
  eth_signTypedData_v4: "Sign a message",
  personal_sign: "Sign a message",
  eth_sign: "Sign a message",
};

const finding = (code, severity, message) => ({ code, severity, message });
const UNREADABLE = finding(
  "UNREADABLE_REQUEST",
  "unknown",
  "This request is not written the way wallets expect, so it could not be checked.",
);

const NETWORK_UNCLEAR = finding(
  "NETWORK_UNCLEAR",
  "unknown",
  "The site names one network and your wallet is on another, so it is not clear where this would happen.",
);

/** True for names that only mean something on your own computer or network. No list could know them. */
export function isLocal(host) {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost") || name === "[::1]") return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(name);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

const chainOf = (value) => {
  try {
    return Number(BigInt(value));
  } catch {
    return null;
  }
};
const given = (v) => v !== undefined && v !== null;
const isAddress = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

function transaction(t, fallbackFrom) {
  const from = t?.from ?? fallbackFrom;
  const data = t?.data ?? t?.input;
  if (!isAddress(from) || (given(t.to) && !isAddress(t.to))) return null;
  if (given(data) && !/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) return null;
  const value = !given(t.value) || t.value === "0x" ? undefined : t.value;
  return {
    from,
    ...(t.to ? { to: t.to } : {}),
    ...(value === undefined ? {} : { value }),
    ...(data ? { data } : {}),
    ...(t.authorizationList
      ? {
          authorizationList: t.authorizationList.map((a) => ({
            chainId: a.chainId,
            address: a.address ?? a.contractAddress,
            nonce: a.nonce,
          })),
        }
      : {}),
  };
}

/** The text behind a personal_sign message, or null when it is not text. */
export function textOf(message) {
  if (typeof message !== "string") return null;
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(message)) return message;
  const bytes = Uint8Array.from(message.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function plainMessage(params, host) {
  // The order of the two parameters differs between sites, so the one that is not an address is the message.
  const message = isAddress(params[0]) && params[1] !== undefined ? params[1] : params[0];
  const text = textOf(message);
  if (text === null)
    return [
      finding(
        "BLIND_SIGNATURE",
        "warn",
        "The message is raw data instead of words. Nobody can tell you what it allows.",
      ),
    ];
  const signIn = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(\S+) wants you to sign in with your Ethereum account:/i.exec(
    text,
  );
  if (signIn && signIn[1].toLowerCase() !== host.toLowerCase())
    return [
      finding(
        "SIGN_IN_FOR_ANOTHER_SITE",
        "block",
        `You are on ${host}, but this signs you in to ${signIn[1].slice(0, 100)}. Whoever gets it can be you there.`,
      ),
    ];
  return [];
}

/**
 * What has to be asked for one wallet request. `host` is the site as the browser names it.
 * Returns null for requests that need no check.
 */
export function plan({ method, params, chainId }, host) {
  const asks = ASKS[method];
  if (!asks) return null;
  const list = Array.isArray(params) ? params : params ? [params] : [];
  const here = chainOf(chainId);
  const out = { asks, calls: [], findings: [] };
  // A network the wallet did not name could be ours. If the site and the wallet disagree, the check says so.
  const elsewhere = (named) => {
    const there = given(named) ? chainOf(named) : here;
    if (there !== here && (there === null || there === CHAIN_ID || here === CHAIN_ID))
      out.findings.push(NETWORK_UNCLEAR);
    return here !== null && here !== CHAIN_ID && there !== null && there !== CHAIN_ID;
  };

  if (method === "eth_sendTransaction" || method === "eth_signTransaction") {
    const t = list[0];
    if (elsewhere(t?.chainId)) return out;
    const body = transaction(t);
    if (body) out.calls.push({ path: "check/tx", body });
    else out.findings.push(UNREADABLE);
  } else if (method === "wallet_sendCalls") {
    const batch = list[0];
    if (elsewhere(batch?.chainId)) return out;
    const calls = Array.isArray(batch?.calls) ? batch.calls : [];
    const bodies = calls.map((c) => transaction(c, batch.from));
    if (!calls.length || calls.length > MAX_CALLS || bodies.includes(null)) out.findings.push(UNREADABLE);
    else out.calls.push(...bodies.map((body) => ({ path: "check/tx", body })));
  } else if (method === "eth_signTypedData_v4" || method === "eth_signTypedData_v3") {
    let typed = list[1];
    try {
      if (typeof typed === "string") typed = JSON.parse(typed);
    } catch {
      typed = null;
    }
    if (!isAddress(list[0]) || !typed?.domain || !typed.types || !typed.primaryType || !typed.message)
      out.findings.push(UNREADABLE);
    else if (here === null || here === CHAIN_ID || chainOf(typed.domain.chainId) === CHAIN_ID) {
      const { domain, types, primaryType, message } = typed;
      out.calls.push({
        path: "check/typed-data",
        body: { signer: list[0], typedData: { domain, types, primaryType, message } },
      });
    }
  } else if (method === "eth_sign" || method === "eth_signTypedData") {
    out.findings.push(
      finding(
        "BLIND_SIGNATURE",
        method === "eth_sign" ? "block" : "warn",
        method === "eth_sign"
          ? "This old way of signing can hide a whole transaction. No honest site needs it."
          : "This old kind of signature can’t be read by the rules. Only sign it for an app you trust.",
      ),
    );
  } else if (method === "personal_sign") {
    out.findings.push(...plainMessage(list, host));
  }
  return out;
}

const RANK = { ALLOW: 0, WARN: 1, UNKNOWN: 2, BLOCK: 3 };
const OF = { warn: "WARN", unknown: "UNKNOWN", block: "BLOCK" };

/** One verdict out of everything that was found. A check that got no answer never counts as a good one. */
export function judge(findings) {
  let verdict = "ALLOW";
  for (const f of findings) if (RANK[OF[f.severity]] > RANK[verdict]) verdict = OF[f.severity];
  const seen = new Set();
  return {
    verdict,
    findings: findings
      .filter((f) => !seen.has(f.code + f.message) && seen.add(f.code + f.message))
      .sort((a, b) => RANK[OF[b.severity]] - RANK[OF[a.severity]]),
  };
}

export const noAnswer = (what) =>
  finding(
    "NO_ANSWER",
    "unknown",
    `Noderune could not check the ${what} just now. Wait a minute and try again.`,
  );
