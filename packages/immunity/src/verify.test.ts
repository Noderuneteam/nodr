import { getAddress, pad, toHex, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { verifyTxReport, type TxFacts } from "./verify.js";

const VICTIM = getAddress("0x1000000000000000000000000000000000000001");
const DRAINER = getAddress("0x2000000000000000000000000000000000000002");
const ROUTER = getAddress("0x3000000000000000000000000000000000000003");
const TOKEN = getAddress("0x4000000000000000000000000000000000000004");
const HASH = `0x${"ab".repeat(32)}` as Hex;

const transfer = (from: Address, to: Address, amount: bigint): TxFacts["logs"][number] => ({
  address: TOKEN,
  topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(from), pad(to)],
  data: toHex(amount, { size: 32 }),
});

const verify = (over: Partial<TxFacts> | null) =>
  verifyTxReport(
    {
      getTx: async () =>
        over && { hash: HASH, from: DRAINER, to: ROUTER, value: 0n, status: "success", logs: [], ...over },
    },
    { txHash: HASH, reporter: VICTIM, protectedAddresses: [ROUTER] },
  );

describe("verifyTxReport", () => {
  it("is strong when someone else moved the reporter's tokens", async () => {
    const r = await verify({ logs: [transfer(VICTIM, DRAINER, 5n)] });
    expect(r.outcome).toBe("strong");
    expect(r.candidates).toEqual([{ address: DRAINER, role: "caller" }]); // never the protected router
    expect(r.outflows).toEqual([{ asset: TOKEN, to: DRAINER, amount: "5" }]);
  });

  it("is weak when something came back, or the reporter sent it", async () => {
    const theft = transfer(VICTIM, DRAINER, 5n);
    expect((await verify({ logs: [theft, transfer(DRAINER, VICTIM, 1n)] })).outcome).toBe("weak");
    expect((await verify({ from: VICTIM, logs: [theft] })).outcome).toBe("weak");
  });

  it("is not fooled by an empty transfer back", async () => {
    const r = await verify({ logs: [transfer(VICTIM, DRAINER, 5n), transfer(DRAINER, VICTIM, 0n)] });
    expect(r.outcome).toBe("strong");
  });

  it("has nothing to judge without an outflow or a successful transaction", async () => {
    expect((await verify({})).outcome).toBe("none");
    expect((await verify({ status: "reverted" })).outcome).toBe("reverted");
    expect((await verify(null)).outcome).toBe("not_found");
  });
});
