import { describe, expect, it } from "vitest";
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  maxUint256,
  pad,
  parseAbi,
  toEventSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { decodeCall, decodeTypedData, simulateWithRpc, summarizeLogs, TypedDataError } from "./index.js";

const ME = getAddress("0x1111111111111111111111111111111111111111");
const YOU = getAddress("0x2222222222222222222222222222222222222222");
const TOKEN = getAddress("0x3333333333333333333333333333333333333333");
const ZERO32: Hex = `0x${"00".repeat(32)}`;

const abi = parseAbi([
  "function transferFrom(address from, address to, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)",
  "function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function multicall(bytes[] data)",
  "function multicall(uint256 deadline, bytes[] data)",
]);
const read = (data: Hex) => decodeCall(TOKEN, 0n, data);

describe("reading calls", () => {
  const from = { from: ME, to: YOU };
  it.each([
    ["transferFrom", encodeFunctionData({ abi, functionName: "transferFrom", args: [ME, YOU, 5n] })],
    ["safeTransferFrom", encodeFunctionData({ abi, functionName: "safeTransferFrom", args: [ME, YOU, 5n] })],
    [
      "safeTransferFrom with data",
      encodeFunctionData({ abi, functionName: "safeTransferFrom", args: [ME, YOU, 5n, "0x"] }),
    ],
    [
      "safeTransferFrom with an amount",
      encodeFunctionData({ abi, functionName: "safeTransferFrom", args: [ME, YOU, 5n, 2n, "0x"] }),
    ],
    [
      "safeBatchTransferFrom",
      encodeFunctionData({ abi, functionName: "safeBatchTransferFrom", args: [ME, YOU, [5n], [2n], "0x"] }),
    ],
    [
      "transferWithAuthorization",
      encodeFunctionData({
        abi,
        functionName: "transferWithAuthorization",
        args: [ME, YOU, 5n, 0n, 9n, ZERO32, "0x"],
      }),
    ],
    [
      "receiveWithAuthorization",
      encodeFunctionData({
        abi,
        functionName: "receiveWithAuthorization",
        args: [ME, YOU, 5n, 0n, 9n, ZERO32, 27, ZERO32, ZERO32],
      }),
    ],
  ])("sees who loses and who gets in %s", (_name, data) => {
    expect(read(data)[0]).toMatchObject(from);
  });

  it("reads a permit sent as a transaction as the grant it is", () => {
    const data = encodeFunctionData({
      abi,
      functionName: "permit",
      args: [ME, YOU, maxUint256, 9n, 27, ZERO32, ZERO32],
    });
    expect(read(data)[0]).toMatchObject({ spender: YOU, unlimited: true });
  });

  it("opens both kinds of multicall, and stops at a sane depth", () => {
    const inner = encodeFunctionData({ abi, functionName: "setApprovalForAll", args: [YOU, true] });
    const wrap = (data: Hex) => encodeFunctionData({ abi, functionName: "multicall", args: [[data]] });
    const timed = encodeFunctionData({ abi, functionName: "multicall", args: [9n, [inner]] });
    expect(JSON.stringify(read(timed), (_k, v: unknown) => String(v))).toBeTruthy();
    expect(read(timed)).toEqual(read(inner));
    expect(read(wrap(inner))).toEqual(read(inner));
    expect(read(Array.from({ length: 12 }).reduce<Hex>((d) => wrap(d), inner))).not.toEqual(read(inner));
  });

  it("says nothing about a contract creation or a call that is too short to read", () => {
    expect(decodeCall(undefined, 0n, "0x6080")).toEqual([]);
    expect(decodeCall(TOKEN, 0n, "0x12")).toEqual([]);
  });
});

describe("reading what a simulation did", () => {
  const topic = (a: Address) => pad(a, { size: 32 });
  const event = (signature: string, topics: Hex[], data: Hex) => ({
    address: TOKEN,
    topics: [toEventSelector(signature), ...topics],
    data,
  });
  const words = (...n: bigint[]) =>
    encodeAbiParameters(
      n.map(() => ({ type: "uint256" })),
      n,
    );
  const sum = (...logs: ReturnType<typeof event>[]) => summarizeLogs(ME, { status: "0x1", logs });

  it("counts single and batched ERC-1155 items, in and out", () => {
    const single = "TransferSingle(address,address,address,uint256,uint256)";
    const batch = "TransferBatch(address,address,address,uint256[],uint256[])";
    const out = sum(
      event(single, [topic(YOU), topic(ME), topic(YOU)], words(7n, 2n)),
      event(batch, [topic(YOU), topic(ME), topic(YOU)], "0x"),
    );
    expect(out.changes.map((c) => c.delta)).toEqual([-2n, -1n]);
    expect(out.recipients).toEqual([YOU]);
    expect(sum(event(single, [topic(YOU), topic(YOU), topic(ME)], words(7n, 2n))).changes[0]?.delta).toBe(2n);
  });

  it("reads approvals for one item, for a collection, and their removal", () => {
    const approval = "Approval(address,address,uint256)";
    const r = sum(
      event(approval, [topic(ME), topic(YOU), toHex(7n, { size: 32 })], "0x"),
      event(approval, [topic(ME), topic(zeroAddress), toHex(7n, { size: 32 })], "0x"),
      event("ApprovalForAll(address,address,bool)", [topic(ME), topic(YOU)], words(1n)),
      event(approval, [topic(YOU), topic(ME)], words(5n)),
    );
    expect(r.approvals.map((a) => [a.amount, a.forAll])).toEqual([
      [1n, false],
      [0n, false],
      [1n, true],
    ]);
  });

  it("skips events that only look like the real ones", () => {
    const r = sum(
      event("Transfer(address,address,uint256)", [topic(ME)], words(5n)),
      event("Transfer(address,address,uint256)", [topic(ME), topic(YOU)], "0x"),
      event(
        "TransferSingle(address,address,address,uint256,uint256)",
        [topic(YOU), topic(ME), topic(YOU)],
        "0x",
      ),
      event("Approval(address,address,uint256)", [topic(ME), topic(YOU)], "0x"),
      event("ApprovalForAll(address,address,bool)", [topic(ME), topic(YOU)], "0x"),
    );
    expect([r.changes, r.approvals]).toEqual([[], []]);
  });

  it("asks the node for a dry run, and refuses an empty answer", async () => {
    const asked: unknown[] = [];
    const client = (answer: unknown) =>
      ({
        request: (q: unknown) => {
          asked.push(q);
          return Promise.resolve(answer);
        },
      }) as unknown as PublicClient;
    const good = [{ number: "0x10", calls: [{ status: "0x1", logs: [], gasUsed: "0x5208" }] }];
    const r = await simulateWithRpc(client(good), { from: ME, to: YOU, value: 5n, data: "0x12345678" });
    expect(r).toMatchObject({ ok: true, blockNumber: 16n, gasUsed: 21000n });
    expect(asked[0]).toMatchObject({ method: "eth_simulateV1" });
    const bad = await simulateWithRpc(client([{ calls: [{ status: "0x0", logs: [] }] }]), { from: ME });
    expect(bad).toMatchObject({ ok: false, error: "execution reverted" });
    await expect(simulateWithRpc(client([]), { from: ME })).rejects.toThrow(/no call result/);
  });
});

describe("refusing signatures a wallet would refuse too", () => {
  const types = {
    Permit: ["owner address", "spender address", "value uint256", "nonce uint256", "deadline uint256"].map(
      (f) => ({ name: f.split(" ")[0]!, type: f.split(" ")[1]! }),
    ),
  };
  const domain = { name: "T", chainId: 4663, verifyingContract: TOKEN };
  const message = { owner: ME, spender: YOU, value: "1", nonce: "0", deadline: "9" };
  it.each([
    ["a spender that is no address", { ...message, spender: "0x12" }, domain],
    ["an amount that is no number", { ...message, value: "lots" }, domain],
    ["a chain that is no number", message, { ...domain, chainId: "one" }],
    ["a contract that is no address", message, { ...domain, verifyingContract: "token" }],
  ])("%s", (_name, m, d) => {
    expect(() => decodeTypedData({ domain: d, types, primaryType: "Permit", message: m })).toThrow(
      TypedDataError,
    );
  });
});
