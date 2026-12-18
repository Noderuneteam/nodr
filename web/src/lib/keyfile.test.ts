import { describe, expect, it } from "vitest";
import {
  formatMetaAddress,
  generateStealthKeys,
  stealthKeysFromPrivate,
} from "../../../packages/privacy/src/stealth";
import { KeyFileError, openKeys, sealKeys } from "./keyfile";

const keys = generateStealthKeys();
const code = formatMetaAddress(keys);

describe("key file", () => {
  it("gives back the same keys and never holds them in the clear", async () => {
    const file = await sealKeys(keys, code, "correct horse battery");
    expect(file).not.toContain(keys.spendingPrivateKey.slice(2));
    expect(file).not.toContain(keys.viewingPrivateKey.slice(2));
    const back = await openKeys(file, "correct horse battery");
    expect(stealthKeysFromPrivate(back.spending, back.viewing)).toEqual(keys);
    expect(back.code).toBe(code);
  });
  it("refuses a wrong password, a short one, a changed code and junk", async () => {
    await expect(sealKeys(keys, code, "short")).rejects.toThrow(KeyFileError);
    const file = await sealKeys(keys, code, "correct horse battery");
    await expect(openKeys(file, "correct horse batterY")).rejects.toThrow("does not open");
    const other = formatMetaAddress(generateStealthKeys());
    await expect(openKeys(file.replace(code, other), "correct horse battery")).rejects.toThrow(
      "does not open",
    );
    await expect(openKeys(file.replace("600000", "999999999"), "correct horse battery")).rejects.toThrow(
      "changed",
    );
    for (const junk of ["", "{}", "null", "[]", "hello"])
      await expect(openKeys(junk, "x")).rejects.toThrow("not a key file");
  });
});
