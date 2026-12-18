import { getAddress, isAddress, type Address } from "viem";

export interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface TxRequest {
  from: Address;
  to?: Address;
  data?: string;
  value?: string;
  authorizationList?: unknown[];
}

export type Request =
  | { kind: "address"; address: Address }
  | { kind: "domain"; url: string }
  | { kind: "tx"; tx: TxRequest }
  | { kind: "typed"; signer: Address; typedData: TypedData };

export type Detected =
  | { ok: true; request: Request }
  /** `needsWallet`: everything is there except which wallet would sign. */
  | { ok: false; message: string; needsWallet?: boolean };

const fail = (message: string): Detected => ({ ok: false, message });
const asAddress = (v: unknown): Address | undefined =>
  typeof v === "string" && isAddress(v, { strict: false }) ? getAddress(v) : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isTypedData = (v: unknown): v is TypedData =>
  isRecord(v) && isRecord(v["types"]) && isRecord(v["message"]) && typeof v["primaryType"] === "string";

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function fromObject(input: unknown, wallet: Address | undefined): Detected {
  let value = input;
  let signer = wallet;

  // The shape wallets log: { method, params }.
  if (isRecord(value) && typeof value["method"] === "string" && Array.isArray(value["params"])) {
    const params = value["params"] as unknown[];
    if (value["method"].startsWith("eth_signTypedData")) {
      signer = asAddress(params[0]) ?? signer;
      value = typeof params[1] === "string" ? parseJson(params[1]) : params[1];
    } else if (value["method"] === "eth_sendTransaction" || value["method"] === "eth_signTransaction") {
      value = params[0];
    } else {
      return fail(
        `Noderune reads transactions and typed signatures. It cannot read a ${value["method"].slice(0, 40)} request.`,
      );
    }
  }

  if (isTypedData(value)) {
    const owner =
      asAddress(value.message["owner"]) ??
      asAddress(value.message["from"]) ??
      asAddress(value.message["offerer"]);
    const who = signer ?? owner;
    if (!who)
      return { ok: false, needsWallet: true, message: "Add the wallet address that was asked to sign this." };
    const { types, primaryType, message } = value;
    return {
      ok: true,
      request: {
        kind: "typed",
        signer: who,
        typedData: { domain: isRecord(value.domain) ? value.domain : {}, types, primaryType, message },
      },
    };
  }

  if (isRecord(value) && ("to" in value || "data" in value || "input" in value)) {
    const from = asAddress(value["from"]) ?? wallet;
    if (!from)
      return { ok: false, needsWallet: true, message: "Add the wallet address that would send this." };
    const to = asAddress(value["to"]);
    if (value["to"] && !to) return fail('The "to" address in this request is not a valid address.');
    const data = value["data"] ?? value["input"];
    const amount = value["value"];
    return {
      ok: true,
      request: {
        kind: "tx",
        tx: {
          from,
          ...(to ? { to } : {}),
          ...(typeof data === "string" ? { data } : {}),
          ...(typeof amount === "string" || typeof amount === "number" ? { value: String(amount) } : {}),
          ...(Array.isArray(value["authorizationList"])
            ? { authorizationList: value["authorizationList"] }
            : {}),
        },
      },
    };
  }
  return fail(
    "This JSON is not a transaction or a typed signature. Copy the whole request your wallet shows.",
  );
}

/** Works out what was pasted. Anything that could be a secret stops here and is never sent. */
export function detect(raw: string, walletInput = ""): Detected {
  const text = raw.trim();
  if (!text) return fail("Paste an address, a link, a transaction or a signature request first.");
  const wallet = asAddress(walletInput.trim());

  const words = text.toLowerCase().split(/\s+/);
  if (words.length >= 12 && words.length <= 24 && words.every((w) => /^[a-z]{3,8}$/.test(w)))
    return fail(
      "That looks like a recovery phrase, so it was not sent anywhere. Never paste it into a website, including this one.",
    );
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(text))
    return fail(
      "That is either a transaction hash or a private key, so it was not sent anywhere. Paste the request itself, before it is signed.",
    );

  const address = asAddress(text);
  if (address) return { ok: true, request: { kind: "address", address } };
  if (/^0x[0-9a-fA-F]{1,63}$/.test(text))
    return fail("This address has the wrong length. An address is 0x followed by 40 characters.");
  if (/^0x[0-9a-fA-F]+$/.test(text))
    return fail("That is only the data part. Paste the whole request as JSON, with from, to and data.");

  if (text.startsWith("{") || text.startsWith("[")) {
    const value = parseJson(text);
    if (value === undefined) return fail("This JSON is cut off or damaged. Copy the whole request again.");
    return fromObject(Array.isArray(value) ? value[0] : value, wallet);
  }

  if (!/\s/.test(text) && /^(https?:\/\/)?[^\s/?#]+\.[^\s/?#]{2,}/i.test(text))
    return { ok: true, request: { kind: "domain", url: text } };
  return fail(
    "Noderune could not tell what this is. It reads addresses, links, transactions and typed signatures.",
  );
}
