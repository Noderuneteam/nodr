import { expect, it } from "vitest";
import { standing } from "./nodr";

const at = (o: Partial<Parameters<typeof standing>[0]>) =>
  standing({ holder: false, average: 0, needed: 1_000_000, held: null, ...o });

it("says what is missing, or that nothing is", () => {
  expect(at({ held: 0 })).toContain("Every tool works without it");
  expect(at({ held: 400_000.5, average: 10 })).toContain("You hold 600,000 less than it takes");
  expect(at({ held: 1_000_000, average: 20_000 })).toContain("catches up by itself");
  expect(at({ average: 20_000 })).toContain("1,000,000");
});
it("tells a holder who sold that it will end", () => {
  expect(at({ holder: true, average: 1_200_000, held: 1_500_000 })).toContain("nothing to claim");
  expect(at({ holder: true, average: 1_200_000, held: 5 })).toContain("ends once");
  expect(at({ holder: true, average: 1_200_000 })).toContain("nothing to claim");
});
