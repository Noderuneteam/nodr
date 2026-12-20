import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";

/** Used while the site is built: packs ../extension, the same bytes every time for the same files. */
const ROOT = join(process.cwd(), "..", "extension");
const FOLDER = "noderune-extension/";
const DATE = ((2026 - 1980) << 9) | (12 << 5) | 20;

function pack(): Buffer {
  const names = readdirSync(ROOT, { recursive: true })
    .map((f) => String(f).replaceAll("\\", "/"))
    .filter((f) => /\.[a-z]+$/.test(f) && !/\.test\.js$|\.md$/.test(f))
    .sort();
  const parts: Buffer[] = [];
  const index: Buffer[] = [];
  let at = 0;
  for (const name of names) {
    const data = readFileSync(join(ROOT, name));
    const path = Buffer.from(FOLDER + name);
    // Version 2.0, UTF-8 names, stored as they are, then date, checksum, sizes and the length of the name.
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(0x0800, 2);
    about.writeUInt16LE(DATE, 8);
    about.writeUInt32LE(crc32(data), 10);
    about.writeUInt32LE(data.length, 14);
    about.writeUInt32LE(data.length, 18);
    about.writeUInt16LE(path.length, 22);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    about.copy(entry, 6);
    entry.writeUInt32LE(at, 42);
    index.push(entry, path);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), about, path, data]);
    parts.push(local);
    at += local.length;
  }
  const list = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
}

export const EXTENSION = pack();
export const EXTENSION_HASH = createHash("sha256").update(EXTENSION).digest("hex");
export const EXTENSION_VERSION = (
  JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8")) as { version: string }
).version;
