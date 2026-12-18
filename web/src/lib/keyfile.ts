import type { Hex } from "viem";
import type { StealthKeys } from "../../../packages/privacy/src/stealth";

/**
 * The backup of somebody's stealth keys: one small text file, locked with a password.
 * Made and opened in the browser only. The password is never stored and cannot be reset.
 */
interface KeyFile {
  type: "stealth-keys";
  version: 1;
  /** Public, so that a file can be told apart from another one without opening it. */
  code: string;
  kdf: { name: "PBKDF2-SHA-256"; rounds: number; salt: string };
  cipher: { name: "AES-256-GCM"; iv: string };
  data: string;
}

export class KeyFileError extends Error {}

export const MIN_PASSWORD = 10;
const ROUNDS = 600_000;
/** A changed file must not be able to freeze the page with an endless count. */
const MAX_ROUNDS = 5_000_000;

const toText = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const toBytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function lock(password: string, salt: Uint8Array<ArrayBuffer>, rounds: number): Promise<CryptoKey> {
  const raw = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password.normalize("NFKC")),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds },
    raw,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function sealKeys(keys: StealthKeys, code: string, password: string): Promise<string> {
  if (password.length < MIN_PASSWORD) throw new KeyFileError(`Use at least ${MIN_PASSWORD} characters.`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(
    JSON.stringify({ spending: keys.spendingPrivateKey, viewing: keys.viewingPrivateKey }),
  );
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(code) },
    await lock(password, salt, ROUNDS),
    plain,
  );
  const file: KeyFile = {
    type: "stealth-keys",
    version: 1,
    code,
    kdf: { name: "PBKDF2-SHA-256", rounds: ROUNDS, salt: toText(salt) },
    cipher: { name: "AES-256-GCM", iv: toText(iv) },
    data: toText(new Uint8Array(data)),
  };
  return JSON.stringify(file, null, 2);
}

/** The private halves in a backup. The caller rebuilds the public ones and compares the code. */
export async function openKeys(
  text: string,
  password: string,
): Promise<{ spending: Hex; viewing: Hex; code: string }> {
  let f: Partial<KeyFile>;
  try {
    f = JSON.parse(text) as Partial<KeyFile>;
  } catch {
    throw new KeyFileError("This is not a key file from here.");
  }
  if (
    f?.type !== "stealth-keys" ||
    f.version !== 1 ||
    typeof f.code !== "string" ||
    typeof f.data !== "string"
  )
    throw new KeyFileError("This is not a key file from here.");
  const rounds = f.kdf?.rounds;
  if (!Number.isInteger(rounds) || rounds! < 1 || rounds! > MAX_ROUNDS)
    throw new KeyFileError("This key file was changed or is damaged.");
  let plain: ArrayBuffer;
  try {
    const key = await lock(password, toBytes(f.kdf!.salt), rounds!);
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toBytes(f.cipher!.iv), additionalData: new TextEncoder().encode(f.code) },
      key,
      toBytes(f.data),
    );
  } catch {
    throw new KeyFileError(
      "That password does not open this file. If you are sure of it, the file may be damaged.",
    );
  }
  const { spending, viewing } = JSON.parse(new TextDecoder().decode(plain)) as {
    spending: Hex;
    viewing: Hex;
  };
  return { spending, viewing, code: f.code };
}
