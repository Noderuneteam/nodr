import { describe, expect, it } from "vitest";
import { ago, facts, type TokenReport } from "./token-check";

const report: TokenReport = {
  address: "0x00000000000000000000000000000000000000a1",
  symbol: "MEME",
  known: false,
  verdict: "ALLOW",
  findings: [],
  market: { name: "Uniswap v4", address: "0x00000000000000000000000000000000000000b1", ownCode: false },
  sale: { canSell: true, lostOnBuy: 0, lostOnSale: 0, holdersTried: 4, holdersCanSell: 4 },
  trade: null,
  lastSale: 1_000,
  recentRead: true,
  owner: null,
  powers: [],
  codeCanChange: false,
};
const answers = (r: Partial<TokenReport>) => facts({ ...report, ...r }, 8_300).map((f) => f.answer);

describe("the token check in words", () => {
  it("says how long ago", () => {
    expect([ago(100, 130), ago(100, 160), ago(100, 7_400), ago(0, 200_000), ago(500, 100)]).toEqual([
      "Less than a minute ago",
      "1 minute ago",
      "2 hours ago",
      "2 days ago",
      "Less than a minute ago",
    ]);
  });
  it("answers every question of a clean token", () => {
    expect(answers({})).toEqual([
      "Yes, right now. In our test a new wallet bought it and sold it again an hour later. So could 4 recent holders.",
      "Nothing. The market’s own fee comes on top.",
      "2 hours ago.",
      "Nobody, as far as its code shows.",
      "On its largest Uniswap v4 market.",
    ]);
  });
  it("tells what its market did in our test", () => {
    const market = { ...report.market!, ownCode: true };
    const fine = answers({ market, trade: { canSell: true, lost: 582 } });
    expect(fine[2]).toBe("5.8% for both together in our test, with all fees, for a trade of a few dollars.");
    expect(fine.at(-1)).toMatch(/Our test went through it\.$/);
    expect(answers({ market, trade: { canSell: false, lost: 10_000 } })[0]).toMatch(/^No\./);
    expect(answers({ market, sale: null, trade: { canSell: false, lost: 10_000 } })[0]).toMatch(/^No\./);
    expect(answers({ market }).at(-1)).toMatch(/We could not test that code\.$/);
  });
  it("never answers for what was not tested", () => {
    const none = answers({ sale: null, market: null, lastSale: null });
    expect(none.slice(0, 2)).toEqual(["We could not test it.", "We could not test it."]);
    expect(answers({ lastSale: null, recentRead: false })[2]).toMatch(/could not read/);
    const market = { ...report.market!, ownCode: true };
    expect(answers({ market })[4]).toMatch(/code of its own.*could not test that code/);
  });
  it("counts the holders who are stuck, and the cost", () => {
    const sale = { canSell: true, lostOnBuy: 500, lostOnSale: 1_250, holdersTried: 4, holdersCanSell: 1 };
    expect(answers({ sale })[0]).toMatch(/Of 4 recent holders, 1 could\.$/);
    expect(answers({ sale })[1]).toBe(
      "5% when you buy, up to 12.5% when you sell. The market’s own fee comes on top.",
    );
  });
});
