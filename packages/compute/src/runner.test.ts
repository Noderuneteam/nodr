import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { IMAGES } from "./catalog.js";
import { RUNNER_HASH, RUNNER_URL } from "./setups.js";

const FILE = new URL("../../../web/public/machine/runner-1.py", import.meta.url);

it("is the job page machines check for", () => {
  expect(RUNNER_URL.endsWith("/machine/runner-1.py")).toBe(true);
  expect(createHash("sha256").update(readFileSync(FILE)).digest("hex")).toBe(RUNNER_HASH);
});

it("is never started unchecked", () => {
  const users = IMAGES.filter((i) => i.setup?.includes(RUNNER_URL));
  expect(users.map((i) => i.id)).toEqual(["transcribe", "fine-tune", "run-script"]);
  for (const { setup } of users) expect(setup).toContain(`${RUNNER_HASH}  /opt/noderune/runner.py`);
});
