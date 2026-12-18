import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, maxUint256, pad, parseAbi, type Address, type Hex } from "viem";
import {
  checkAddress,
  checkTransaction,
  checkTypedData,
  classifyCode,
  decodeCall,
  decodeTypedData,
  findLookalike,
  PERMIT2,
  summarizeLogs,
  TypedDataError,
  type EngineDeps,
  type SimulationResult,
  type TypedDataInput,
} from "./index.js";

const USER = getAddress("0x1111111111111111111111111111111111111111");
const EOA = getAddress("0x2222222222222222222222222222222222222222");
const APP = getAddress("0x3333333333333333333333333333333333333333");
const TOKEN = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const NFT = getAddress("0x4444444444444444444444444444444444444444");
const DELEGATE = getAddress("0x5555555555555555555555555555555555555555");
const NOW = 1_800_000_000n;

const abi = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function transfer(address to, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function multicall(bytes[] data)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);

const CONTRACT_CODE: Hex = "0x6080604052";
const delegatedCode = (to: Address): Hex => `0xef0100${to.slice(2).toLowerCase()}`;

const okSim = (over: Partial<SimulationResult> = {}): SimulationResult => ({
  ok: true,
  changes: [],
  approvals: [],
  recipients: [],
  ...over,
});

function deps(
  o: {
    codes?: Record<string, Hex>;
    sim?: SimulationResult | Error;
    listed?: Record<string, string>;
    getCodeFails?: boolean;
    threatsFail?: boolean;
  } = {},
): EngineDeps {
  return {
    now: () => NOW,
    chain: {
      chainId: 4663,
      async getCode(a) {
        if (o.getCodeFails) throw new Error("rpc down");
        return o.codes?.[getAddress(a)] ?? "0x";
      },
      async simulate() {
        if (o.sim instanceof Error) throw o.sim;
        return o.sim ?? okSim();
      },
    },
    threats: {
      async listedAddresses(addrs) {
        if (o.threatsFail) throw new Error("db down");
        const m = new Map<Address, string>();
        for (const a of addrs) if (o.listed?.[a]) m.set(a, o.listed[a]!);
        return m;
      },
    },
  };
}

const codes = { [APP]: CONTRACT_CODE, [TOKEN]: CONTRACT_CODE, [NFT]: CONTRACT_CODE };
const codesOf = (f: { code: string }[]) => f.map((x) => x.code).sort();

describe("decodeCall", () => {
  it("decodes approve, transfer, native value and unknown calls", () => {
    const approve = decodeCall(
      TOKEN,
      0n,
      encodeFunctionData({ abi, functionName: "approve", args: [EOA, maxUint256] }),
    );
    expect(approve).toEqual([
      { kind: "token_approve", token: TOKEN, spender: EOA, amount: maxUint256, unlimited: true },
    ]);

    const transfer = decodeCall(
      TOKEN,
      5n,
      encodeFunctionData({ abi, functionName: "transfer", args: [EOA, 7n] }),
    );
    expect(transfer.map((a) => a.kind)).toEqual(["native_transfer", "token_transfer"]);

    expect(decodeCall(APP, 0n, "0xdeadbeef00")).toEqual([
      { kind: "contract_call", to: APP, selector: "0xdeadbeef" },
    ]);
    expect(decodeCall(undefined, 0n, "0x6080")).toEqual([]);
  });

  it("decodes self-multicalls recursively and Permit2 approve", () => {
    const inner = encodeFunctionData({ abi, functionName: "approve", args: [EOA, 1n] });
    const outer = encodeFunctionData({ abi, functionName: "multicall", args: [[inner, inner]] });
    expect(decodeCall(TOKEN, 0n, outer).filter((a) => a.kind === "token_approve")).toHaveLength(2);

    const p2 = encodeFunctionData({
      abi: [abi[4]!],
      functionName: "approve",
      args: [TOKEN, APP, 2n ** 160n - 1n, 0],
    });
    expect(decodeCall(PERMIT2, 0n, p2)).toEqual([
      {
        kind: "permit2_approve",
        via: PERMIT2,
        token: TOKEN,
        spender: APP,
        amount: 2n ** 160n - 1n,
        expiration: 0n,
        unlimited: true,
      },
    ]);
  });
});

describe("summarizeLogs", () => {
  const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as Hex;
  const topic = (a: Address) => pad(a.toLowerCase() as Hex, { size: 32 });
  const word = (v: bigint) => pad(`0x${v.toString(16)}` as Hex, { size: 32 });

  it("tracks native, ERC-20, NFT in/out and approvals for the account only", () => {
    const r = summarizeLogs(USER, {
      status: "0x1",
      logs: [
        {
          address: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          topics: [T, topic(USER), topic(EOA)],
          data: word(10n),
        },
        { address: TOKEN, topics: [T, topic(USER), topic(APP)], data: word(500n) },
        { address: TOKEN, topics: [T, topic(EOA), topic(APP)], data: word(999n) },
        { address: NFT, topics: [T, topic(APP), topic(USER), word(42n)], data: "0x" },
        {
          address: TOKEN,
          topics: [
            "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",
            topic(USER),
            topic(EOA),
          ],
          data: word(77n),
        },
        {
          address: NFT,
          topics: [
            "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31",
            topic(USER),
            topic(EOA),
          ],
          data: word(1n),
        },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.changes).toEqual([
      { asset: "native", delta: -10n },
      { asset: `erc20:${TOKEN.toLowerCase()}`, token: TOKEN, delta: -500n },
      { asset: `nft:${NFT.toLowerCase()}:42`, token: NFT, tokenId: 42n, delta: 1n },
    ]);
    expect(r.recipients.sort()).toEqual([EOA, APP].sort());
    expect(r.approvals).toEqual([
      { token: TOKEN, spender: EOA, amount: 77n, forAll: false },
      { token: NFT, spender: EOA, amount: 1n, forAll: true },
    ]);
  });

  it("reports reverts", () => {
    const r = summarizeLogs(USER, { status: "0x0", error: { message: "execution reverted: nope" } });
    expect(r).toMatchObject({ ok: false, error: "execution reverted: nope" });
  });
});

describe("addresses", () => {
  it("classifies EOA, delegated EOA and contract", () => {
    expect(classifyCode(USER, "0x").kind).toBe("eoa");
    expect(classifyCode(USER, delegatedCode(DELEGATE))).toEqual({
      address: USER,
      kind: "delegated",
      delegate: DELEGATE,
    });
    expect(classifyCode(USER, CONTRACT_CODE).kind).toBe("contract");
  });

  it("finds poisoned look-alikes but not the address itself", () => {
    const real = getAddress("0xAbCd000000000000000000000000000000001234");
    const fake = getAddress("0xabcd999999999999999999999999999999991234");
    expect(findLookalike(fake, [real])).toBe(real);
    expect(findLookalike(real, [real])).toBeNull();
    expect(findLookalike(EOA, [real])).toBeNull();
  });
});

describe("checkTransaction", () => {
  const approve = (spender: Address, amount: bigint) =>
    ({
      from: USER,
      to: TOKEN,
      data: encodeFunctionData({ abi, functionName: "approve", args: [spender, amount] }),
    }) as const;

  it("blocks an unlimited approval to a personal wallet", async () => {
    const r = await checkTransaction(deps({ codes }), approve(EOA, maxUint256));
    expect(r.verdict).toBe("BLOCK");
    expect(codesOf(r.findings)).toEqual(["APPROVAL_TO_EOA", "UNLIMITED_APPROVAL"]);
    expect(r.fingerprint).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("warns on an approval to a contract and allows a revoke", async () => {
    expect((await checkTransaction(deps({ codes }), approve(APP, 100n))).verdict).toBe("WARN");
    expect((await checkTransaction(deps({ codes }), approve(EOA, 0n))).verdict).toBe("ALLOW");
  });

  it("fails closed when any check cannot run", async () => {
    for (const d of [
      deps({ codes, sim: new Error("rpc") }),
      deps({ getCodeFails: true }),
      deps({ codes, threatsFail: true }),
    ]) {
      const r = await checkTransaction(d, approve(APP, 0n));
      expect(r.verdict).toBe("BLOCK");
      expect(r.findings.some((f) => f.code === "CHECK_UNAVAILABLE")).toBe(true);
    }
  });

  it("blocks listed contracts and poisoned recipients", async () => {
    const listed = await checkTransaction(deps({ codes, listed: { [APP]: "drainer" } }), approve(APP, 1n));
    expect(listed.findings.map((f) => f.code)).toContain("LISTED_THREAT");
    expect(listed.verdict).toBe("BLOCK");

    const real = getAddress("0xAbCd000000000000000000000000000000001234");
    const fake = getAddress("0xabcd999999999999999999999999999999991234");
    const r = await checkTransaction(
      deps({ codes }),
      {
        from: USER,
        to: TOKEN,
        data: encodeFunctionData({ abi, functionName: "transfer", args: [fake, 5n] }),
      },
      { counterparties: [real] },
    );
    expect(r.verdict).toBe("BLOCK");
    expect(r.findings.map((f) => f.code)).toContain("LOOKALIKE_ADDRESS");
  });

  it("takes the wider of what the calldata says and what the simulation sees", async () => {
    const seen = (amount: bigint, forAll = false) =>
      okSim({ approvals: [{ token: TOKEN, spender: EOA, amount, forAll }] });
    const revoke = await checkTransaction(deps({ codes, sim: seen(maxUint256) }), approve(EOA, 0n));
    expect(codesOf(revoke.findings)).toEqual(["APPROVAL_TO_EOA", "UNLIMITED_APPROVAL"]);
    const operator = await checkTransaction(deps({ codes, sim: seen(1n, true) }), approve(EOA, 1n));
    expect(operator.verdict).toBe("BLOCK");
  });

  it("judges an NFT approval by who gets it, not by its number", async () => {
    const one = (spender: Address, tokenId: bigint) =>
      checkTransaction(
        deps({
          codes,
          sim: okSim({ approvals: [{ token: NFT, spender, amount: 1n, tokenId, forAll: false }] }),
        }),
        {
          from: USER,
          to: NFT,
          data: encodeFunctionData({ abi, functionName: "approve", args: [spender, tokenId] }),
        },
      );
    expect(codesOf((await one(EOA, 0n)).findings)).toEqual(["APPROVAL_TO_EOA"]);
    expect(codesOf((await one(APP, maxUint256)).findings)).toEqual(["APPROVAL_NEEDS_CONFIRMATION"]);
  });

  it("blocks when there are more addresses than it can look at", async () => {
    const approvals = Array.from({ length: 30 }, (_, i) => ({
      token: TOKEN,
      spender: getAddress(`0x${(0xabc000 + i).toString(16).padStart(40, "0")}`),
      amount: 1n,
      forAll: false,
    }));
    const many = Object.fromEntries(approvals.map((a) => [a.spender, CONTRACT_CODE]));
    const r = await checkTransaction(deps({ codes: { ...codes, ...many }, sim: okSim({ approvals }) }), {
      from: USER,
      to: APP,
      data: "0x12345678",
    });
    expect(r.verdict).toBe("BLOCK");
    expect(codesOf(r.findings)).toContain("CHECK_UNAVAILABLE");
  });

  it("names a delegation and gives it a fingerprint of its own", async () => {
    const tx = { from: USER, to: APP, data: "0x12345678" } as const;
    const list = [{ chainId: 4663n, address: DELEGATE, nonce: 1n }];
    const plain = await checkTransaction(deps({ codes }), tx);
    const delegating = await checkTransaction(deps({ codes }), { ...tx, authorizationList: list });
    expect(delegating.fingerprint).not.toBe(plain.fingerprint);
    expect(delegating.actions).toContainEqual({
      kind: "eip7702_delegation",
      chainId: 4663n,
      delegate: DELEGATE,
      nonce: 1n,
    });
  });

  it("looks up the contract an account already runs", async () => {
    const r = await checkTransaction(
      deps({ codes: { ...codes, [USER]: delegatedCode(DELEGATE) }, listed: { [DELEGATE]: "drainer" } }),
      { from: USER, to: APP, data: "0x12345678" },
    );
    expect(codesOf(r.findings)).toContain("LISTED_THREAT");
  });

  it("checks approvals that only show up in the simulation", async () => {
    const sim = okSim({ approvals: [{ token: TOKEN, spender: EOA, amount: maxUint256, forAll: false }] });
    const r = await checkTransaction(deps({ codes, sim }), { from: USER, to: APP, data: "0x12345678" });
    expect(r.verdict).toBe("BLOCK");
    expect(r.findings.map((f) => f.code)).toContain("APPROVAL_TO_EOA");
  });

  it("warns when assets leave through unreadable code, but not for a swap", async () => {
    const out = { asset: `erc20:${TOKEN.toLowerCase()}`, token: TOKEN, delta: -5n } as const;
    const drain = await checkTransaction(deps({ codes, sim: okSim({ changes: [out], recipients: [EOA] }) }), {
      from: USER,
      to: APP,
      value: 1n,
      data: "0x12345678",
    });
    expect(drain.findings.map((f) => f.code)).toContain("ASSETS_LEAVE_WITHOUT_RETURN");

    const swap = okSim({ changes: [out, { asset: "native", delta: 3n }], recipients: [APP] });
    expect(
      (await checkTransaction(deps({ codes, sim: swap }), { from: USER, to: APP, data: "0x12345678" }))
        .verdict,
    ).toBe("ALLOW");
  });

  it("warns on a reverting transaction and on a send to the token contract", async () => {
    const r = await checkTransaction(deps({ codes, sim: okSim({ ok: false, error: "boom" }) }), {
      from: USER,
      to: TOKEN,
      data: encodeFunctionData({ abi, functionName: "transfer", args: [TOKEN, 5n] }),
    });
    expect(codesOf(r.findings)).toEqual(["SEND_TO_TOKEN_CONTRACT", "SIMULATION_REVERTED"]);
  });

  it("blocks unknown EIP-7702 delegations and any-chain authorizations", async () => {
    const auth = (chainId: bigint) => ({
      from: USER,
      to: USER,
      authorizationList: [{ chainId, address: DELEGATE, nonce: 0n }],
    });
    const unknown = await checkTransaction(deps({ codes }), auth(4663n));
    expect(unknown.verdict).toBe("BLOCK");
    expect(codesOf((await checkTransaction(deps({ codes }), auth(0n))).findings)).toEqual([
      "EIP7702_ANY_CHAIN",
      "EIP7702_DELEGATION",
    ]);
    const known = await checkTransaction(deps({ codes }), auth(4663n), { delegateAllowlist: [DELEGATE] });
    expect(known.verdict).toBe("WARN");
  });

  it("warns when the sender already runs unknown delegated code", async () => {
    const r = await checkTransaction(
      deps({ codes: { ...codes, [USER]: delegatedCode(DELEGATE) } }),
      approve(EOA, 0n),
    );
    expect(codesOf(r.findings)).toEqual(["ACCOUNT_DELEGATED"]);
  });
});

describe("decodeTypedData / checkTypedData", () => {
  const domain = (o: Record<string, unknown> = {}) => ({
    name: "T",
    version: "1",
    chainId: 4663,
    verifyingContract: TOKEN,
    ...o,
  });
  const permit = (
    o: {
      domain?: Record<string, unknown>;
      value?: string;
      deadline?: string;
      owner?: Address;
      spender?: Address;
    } = {},
  ): TypedDataInput => ({
    domain: o.domain ?? domain(),
    primaryType: "Permit",
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    message: {
      owner: o.owner ?? USER,
      spender: o.spender ?? APP,
      value: o.value ?? "100",
      nonce: "0",
      deadline: o.deadline ?? String(NOW + 600n),
    },
  });

  it("decodes an EIP-2612 permit and fingerprints it with the EIP-712 digest", () => {
    const d = decodeTypedData(permit());
    expect(d.recognized).toBe(true);
    expect(d.chainId).toBe(4663n);
    expect(d.actions[0]).toMatchObject({ kind: "erc2612_permit", token: TOKEN, spender: APP, amount: 100n });
    expect(d.digest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("rejects malformed payloads", () => {
    const bad = permit();
    bad.message.owner = "not-an-address";
    expect(() => decodeTypedData(bad)).toThrow(TypedDataError);
  });

  it("blocks permits for another chain and to personal wallets; warns on long-lived ones", async () => {
    expect(
      (
        await checkTypedData(deps({ codes }), {
          signer: USER,
          typedData: permit({ domain: domain({ chainId: 1 }) }),
        })
      ).verdict,
    ).toBe("BLOCK");
    const toEoa = await checkTypedData(deps({ codes }), {
      signer: USER,
      typedData: permit({ spender: EOA, value: maxUint256.toString() }),
    });
    expect(codesOf(toEoa.findings)).toEqual(["APPROVAL_TO_EOA", "UNLIMITED_APPROVAL"]);
    const long = await checkTypedData(deps({ codes }), {
      signer: USER,
      typedData: permit({ deadline: String(NOW + 90n * 86400n) }),
    });
    expect(codesOf(long.findings)).toEqual(["APPROVAL_NEEDS_CONFIRMATION", "LONG_LIVED_PERMIT"]);
    const other = await checkTypedData(deps({ codes }), { signer: EOA, typedData: permit() });
    expect(other.findings.map((f) => f.code)).toContain("PERMIT_SIGNER_MISMATCH");
  });

  it("decodes Permit2 PermitSingle, and still checks the grant on a look-alike contract", async () => {
    const single: TypedDataInput = {
      domain: { name: "Permit2", chainId: 4663, verifyingContract: PERMIT2 },
      primaryType: "PermitSingle",
      types: {
        PermitSingle: [
          { name: "details", type: "PermitDetails" },
          { name: "spender", type: "address" },
          { name: "sigDeadline", type: "uint256" },
        ],
        PermitDetails: [
          { name: "token", type: "address" },
          { name: "amount", type: "uint160" },
          { name: "expiration", type: "uint48" },
          { name: "nonce", type: "uint48" },
        ],
      },
      message: {
        details: {
          token: TOKEN,
          amount: (2n ** 160n - 1n).toString(),
          expiration: String(NOW + 60n),
          nonce: "0",
        },
        spender: EOA,
        sigDeadline: String(NOW + 60n),
      },
    };
    const r = await checkTypedData(deps({ codes }), { signer: USER, typedData: single });
    expect(r.verdict).toBe("BLOCK");
    expect(codesOf(r.findings)).toEqual(["APPROVAL_TO_EOA", "UNLIMITED_APPROVAL"]);

    const fake = { ...single, domain: { ...single.domain, verifyingContract: APP } };
    const lookalike = await checkTypedData(deps({ codes }), { signer: USER, typedData: fake });
    expect(lookalike.verdict).toBe("BLOCK");
    expect(codesOf(lookalike.findings)).toEqual([
      "APPROVAL_TO_EOA",
      "UNKNOWN_TYPED_DATA",
      "UNLIMITED_APPROVAL",
    ]);
  });

  it("flags transfer authorizations, free listings and missing chain ids", async () => {
    const auth: TypedDataInput = {
      domain: domain(),
      primaryType: "TransferWithAuthorization",
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      message: {
        from: USER,
        to: EOA,
        value: "5",
        validAfter: "0",
        validBefore: String(NOW + 60n),
        nonce: `0x${"00".repeat(32)}`,
      },
    };
    expect(
      codesOf((await checkTypedData(deps({ codes }), { signer: USER, typedData: auth })).findings),
    ).toEqual(["TRANSFER_AUTHORIZATION"]);

    const item = [
      { name: "itemType", type: "uint8" },
      { name: "token", type: "address" },
      { name: "identifierOrCriteria", type: "uint256" },
      { name: "startAmount", type: "uint256" },
      { name: "endAmount", type: "uint256" },
    ];
    const listing: TypedDataInput = {
      domain: { name: "Seaport", version: "1.6", chainId: 4663, verifyingContract: APP },
      primaryType: "OrderComponents",
      types: {
        OrderComponents: [
          { name: "offerer", type: "address" },
          { name: "offer", type: "OfferItem[]" },
          { name: "consideration", type: "ConsiderationItem[]" },
        ],
        OfferItem: item,
        ConsiderationItem: [...item, { name: "recipient", type: "address" }],
      },
      message: {
        offerer: USER,
        offer: [{ itemType: 2, token: NFT, identifierOrCriteria: "1", startAmount: "1", endAmount: "1" }],
        consideration: [
          {
            itemType: 0,
            token: "0x0000000000000000000000000000000000000000",
            identifierOrCriteria: "0",
            startAmount: "1000",
            endAmount: "1000",
            recipient: EOA,
          },
        ],
      },
    };
    expect(
      (await checkTypedData(deps({ codes }), { signer: USER, typedData: listing })).findings.map(
        (f) => f.code,
      ),
    ).toEqual(["FREE_LISTING"]);

    const noChain = permit({ domain: { name: "T", version: "1", verifyingContract: TOKEN } });
    expect(
      (await checkTypedData(deps({ codes }), { signer: USER, typedData: noChain })).findings.map(
        (f) => f.code,
      ),
    ).toContain("MISSING_CHAIN_ID");
  });
});

describe("checkAddress", () => {
  it("allows a clean wallet, warns on delegated code, blocks look-alikes and listed addresses", async () => {
    expect((await checkAddress(deps({ codes }), { address: EOA })).verdict).toBe("ALLOW");
    const d = await checkAddress(deps({ codes: { [EOA]: delegatedCode(DELEGATE) } }), { address: EOA });
    expect(d.verdict).toBe("WARN");
    expect(d.info).toEqual({ address: EOA, kind: "delegated", delegate: DELEGATE });
    expect(
      (
        await checkAddress(
          deps({ listed: { [DELEGATE]: "drainer kit" }, codes: { [EOA]: delegatedCode(DELEGATE) } }),
          { address: EOA },
        )
      ).verdict,
    ).toBe("BLOCK");
    const fake = getAddress("0x2222999999999999999999999999999999992222");
    expect((await checkAddress(deps(), { address: fake }, { counterparties: [EOA] })).verdict).toBe("BLOCK");
  });
});

describe("review fixes", () => {
  const permitFields = [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ];

  it("applies grant checks to renamed permits, and still warns that the type is unknown", async () => {
    const renamed: TypedDataInput = {
      domain: { name: "T", chainId: 4663, verifyingContract: APP },
      primaryType: "FooPermit",
      types: { FooPermit: permitFields },
      message: { owner: USER, spender: EOA, value: "1", nonce: "0", deadline: String(NOW + 60n) },
    };
    const r = await checkTypedData(deps({ codes }), { signer: USER, typedData: renamed });
    expect(r.verdict).toBe("BLOCK");
    expect(codesOf(r.findings)).toEqual(["APPROVAL_TO_EOA", "UNKNOWN_TYPED_DATA"]);
  });

  it("treats a look-alike that does not parse as unknown instead of an error", async () => {
    const odd: TypedDataInput = {
      domain: { name: "T", chainId: 4663, verifyingContract: APP },
      primaryType: "Order",
      types: {
        Order: [
          { name: "spender", type: "string" },
          { name: "permitted", type: "string" },
          { name: "deadline", type: "uint256" },
        ],
      },
      message: { spender: "bob", permitted: "yes", deadline: "1" },
    };
    const r = await checkTypedData(deps({ codes }), { signer: USER, typedData: odd });
    expect(codesOf(r.findings)).toEqual(["UNKNOWN_TYPED_DATA"]);
  });

  it("decodes Permit2-style approve on a clone and reads Permit2 Approval events", async () => {
    const p2 = encodeFunctionData({ abi: [abi[4]!], functionName: "approve", args: [TOKEN, EOA, 5n, 0] });
    const r = await checkTransaction(deps({ codes }), { from: USER, to: APP, data: p2 });
    expect(r.actions[0]).toMatchObject({ kind: "permit2_approve", via: APP, spender: EOA });
    expect(r.verdict).toBe("BLOCK");

    const topic = (a: Address) => pad(a.toLowerCase() as Hex, { size: 32 });
    const s = summarizeLogs(USER, {
      status: "0x1",
      logs: [
        {
          address: PERMIT2,
          topics: [
            "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b",
            topic(USER),
            topic(TOKEN),
            topic(EOA),
          ],
          data: `${pad("0x05", { size: 32 })}${pad("0x00", { size: 32 }).slice(2)}` as Hex,
        },
      ],
    });
    expect(s.approvals).toEqual([{ token: TOKEN, spender: EOA, amount: 5n, forAll: false }]);
  });
});
