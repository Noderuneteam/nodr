/**
 * Validate a renter's SSH public key and return it in canonical form ("type base64"),
 * without the comment. The key is written into the machine's environment, so nothing
 * but a well-formed public key may pass.
 */

const ALLOWED = new Set([
  "ssh-ed25519",
  "sk-ssh-ed25519@openssh.com",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ecdsa-sha2-nistp256@openssh.com",
  "ssh-rsa",
]);

const MIN_RSA_BITS = 2048;

export class SshKeyError extends Error {}

function readString(buf: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 4 > buf.length) throw new SshKeyError("truncated key");
  const len = buf.readUInt32BE(offset);
  const start = offset + 4;
  if (len > buf.length - start) throw new SshKeyError("truncated key");
  return { value: buf.subarray(start, start + len), next: start + len };
}

export function parseSshPublicKey(input: string): string {
  if (typeof input !== "string" || input.length > 4096) throw new SshKeyError("key too long");
  const line = input.trim();
  if (/[\r\n\0]/.test(line)) throw new SshKeyError("one key on one line");
  const parts = line.split(/\s+/);
  if (parts.length < 2) throw new SshKeyError("expected '<type> <base64>'");
  const [type, b64] = parts as [string, string];
  if (!ALLOWED.has(type)) throw new SshKeyError("unsupported key type");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) throw new SshKeyError("invalid base64");
  const blob = Buffer.from(b64, "base64");
  if (blob.toString("base64") !== b64) throw new SshKeyError("invalid base64");

  const inner = readString(blob, 0);
  if (inner.value.toString("latin1") !== type) throw new SshKeyError("key type does not match key data");

  if (type === "ssh-rsa") {
    const e = readString(blob, inner.next);
    const n = readString(blob, e.next);
    if (n.next !== blob.length) throw new SshKeyError("trailing data");
    let bytes = n.value;
    while (bytes.length > 0 && bytes[0] === 0) bytes = bytes.subarray(1);
    const bits = bytes.length === 0 ? 0 : (bytes.length - 1) * 8 + (32 - Math.clz32(bytes[0]!));
    if (bits < MIN_RSA_BITS) throw new SshKeyError(`RSA keys need at least ${MIN_RSA_BITS} bits`);
  } else if (type === "ssh-ed25519") {
    const pk = readString(blob, inner.next);
    if (pk.value.length !== 32 || pk.next !== blob.length) throw new SshKeyError("invalid ed25519 key");
  } else if (blob.length > 1024) {
    throw new SshKeyError("key too long");
  }
  return `${type} ${b64}`;
}
