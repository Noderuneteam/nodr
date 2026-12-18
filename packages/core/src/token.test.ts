import { describe, expect, it } from "vitest";
import { loadPerksConfig } from "./token.js";

const TOKEN_ADDRESS = "0x7777777777777777777777777777777777777777";

describe("loadPerksConfig", () => {
  it("has no token until an address is set, also with the empty lines of the example file", () => {
    for (const env of [{}, { TOKEN_ADDRESS: "", TOKEN_DECIMALS: "18", TOKEN_HOLDER_MIN: "" }]) {
      expect(loadPerksConfig(env)).toEqual({ token: null, aiPerDay: 30, aiPerDayHolder: 150 });
    }
  });
  it("takes an empty line as not set, not as zero", () => {
    const env = { AI_PER_DAY: "", AI_PER_DAY_HOLDER: "", TOKEN_DISCOUNT_GPU_BPS: "" };
    expect(loadPerksConfig(env)).toMatchObject({ aiPerDay: 30, aiPerDayHolder: 150 });
  });
  it("reads amounts as whole tokens", () => {
    const { token } = loadPerksConfig({
      TOKEN_ADDRESS,
      TOKEN_DECIMALS: "6",
      TOKEN_HOLDER_MIN: "250",
      TOKEN_REPORT_REWARD: "10",
    });
    expect(token).toMatchObject({
      holderMinRaw: 250_000_000n,
      reportRewardRaw: 10_000_000n,
      discountGpuBps: 1_000,
      discountServicesBps: 2_500,
    });
  });
  it("refuses half a configuration and absurd discounts", () => {
    expect(() => loadPerksConfig({ TOKEN_ADDRESS })).toThrow(/TOKEN_HOLDER_MIN/);
    expect(() => loadPerksConfig({ TOKEN_ADDRESS: "0x12" })).toThrow(/TOKEN_ADDRESS/);
    expect(() => loadPerksConfig({ TOKEN_DISCOUNT_GPU_BPS: "9000" })).toThrow(/TOKEN_DISCOUNT_GPU_BPS/);
  });
});
