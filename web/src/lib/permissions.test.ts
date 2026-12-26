import { expect, it } from "vitest";
import { amount, headline, reasons, type Permission } from "./permissions";

const p: Permission = {
  token: "0x01",
  symbol: "USDG",
  decimals: 6,
  imitates: false,
  balance: "1500000000",
  allowance: "20000000",
  atRisk: "20000000",
  spender: "0x02",
  spenderKind: "contract",
  spenderName: null,
  spenderSeen: 3,
  listed: null,
  level: "limited",
};

it("writes amounts without rounding up or hiding a small one", () => {
  expect(amount("1500000000", p)).toBe("1,500 USDG");
  expect(amount("1", p)).toBe("less than 0.0001 USDG");
  expect(amount("0", p)).toBe("0 USDG");
  expect(amount("1999999", p)).toBe("1.9999 USDG");
  expect(amount("12", { symbol: "CARD", decimals: 0 })).toBe("12 CARD");
  expect(amount("12", { symbol: "ODD", decimals: null })).toBe("some ODD");
});

it("says what is allowed", () => {
  expect(headline(p)).toBe("Up to 20 USDG");
  expect(headline({ ...p, allowance: null })).toBe("All your USDG");
  expect(headline({ ...p, allowance: null, symbol: null })).toBe("All you hold of a token we can’t name");
});

it("puts the threat list first, and never sends anyone to rescue a fake", () => {
  expect(reasons({ ...p, listed: "drainer", spenderKind: "wallet" })[0]).toMatch(/threat list/);
  expect(reasons({ ...p, imitates: true }).join(" ")).toMatch(/Leave it alone/);
  expect(reasons({ ...p, atRisk: "0" }).join(" ")).toMatch(/You hold none/);
});
