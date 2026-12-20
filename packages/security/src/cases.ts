import { encodeFunctionData, getAddress, maxUint256, parseAbi, type Address, type Hex } from "viem";
import type { TypedDataInput } from "./decode-typed.js";
import type { TxInput } from "./engine.js";
import type { CheckOptions, SimulationResult, Verdict } from "./types.js";

/**
 * The public test cases of the rule engine: what goes in, and exactly which rules must answer. The
 * tests run every one of them and the guide at /docs/rules prints them, so neither can drift.
 */
export interface World {
  /** Code at an address. An address that is not named has none: a personal wallet. */
  codes?: Record<Address, Hex>;
  sim?: SimulationResult;
  listed?: Record<Address, string>;
  /** What cannot be reached during this check. */
  down?: "code" | "simulation" | "threats";
}
export type RuleCase = {
  name: string;
  world?: World;
  opts?: CheckOptions;
  expect: { verdict: Verdict; codes: string[] };
} & (
  | { kind: "transaction"; tx: TxInput }
  | { kind: "signature"; signer: Address; typedData: TypedDataInput }
  | { kind: "address"; address: Address }
);

export const NOW = 1_800_000_000n;
const USER = getAddress("0x1111111111111111111111111111111111111111");
const WALLET = getAddress("0x2222222222222222222222222222222222222222");
const APP = getAddress("0x3333333333333333333333333333333333333333");
const NFT = getAddress("0x4444444444444444444444444444444444444444");
const ACCOUNT_CODE = getAddress("0x5555555555555555555555555555555555555555");
const RUNS_CODE = getAddress("0x6666666666666666666666666666666666666666");
const TOKEN = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const PERMIT2 = getAddress("0x000000000022D473030F116dDEE9F6B43aC78BA3");
const FRIEND = getAddress("0xAbCd000000000000000000000000000000001234");
const IMITATION = getAddress("0xabcd999999999999999999999999999999991234");

const CONTRACT: Hex = "0x6080604052";
const delegated = (to: Address): Hex => `0xef0100${to.slice(2).toLowerCase()}`;
const codes = {
  [APP]: CONTRACT,
  [TOKEN]: CONTRACT,
  [NFT]: CONTRACT,
  [PERMIT2]: CONTRACT,
  [RUNS_CODE]: delegated(ACCOUNT_CODE),
} as Record<Address, Hex>;
const world = (o: World = {}): World => ({ ...o, codes: { ...codes, ...o.codes } });
const sim = (o: Partial<SimulationResult> = {}): SimulationResult => ({
  ok: true,
  changes: [],
  approvals: [],
  recipients: [],
  ...o,
});
const loses = (delta: bigint) => ({
  asset: `erc20:${TOKEN.toLowerCase()}` as const,
  token: TOKEN,
  delta: -delta,
});

const abi = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function increaseAllowance(address spender, uint256 addedValue)",
  "function transfer(address to, uint256 amount)",
  "function transferFrom(address from, address to, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function multicall(bytes[] data)",
]);
const permit2 = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
const call = (to: Address, data: Hex, value?: bigint): TxInput => ({
  from: USER,
  to,
  data,
  ...(value ? { value } : {}),
});
const approve = (spender: Address, amount: bigint) =>
  call(TOKEN, encodeFunctionData({ abi, functionName: "approve", args: [spender, amount] }));
const transfer = (to: Address, amount = 5n) =>
  call(TOKEN, encodeFunctionData({ abi, functionName: "transfer", args: [to, amount] }));
const tx = (
  name: string,
  input: TxInput,
  verdict: Verdict,
  found: string[],
  o: { world?: World; opts?: CheckOptions } = {},
): RuleCase => ({
  kind: "transaction",
  name,
  tx: input,
  world: world(o.world),
  expect: { verdict, codes: found },
  ...(o.opts ? { opts: o.opts } : {}),
});

const TRANSACTIONS: RuleCase[] = [
  tx("Approve a personal wallet for an exact amount", approve(WALLET, 100n), "BLOCK", ["APPROVAL_TO_EOA"]),
  tx("Approve a personal wallet without a limit", approve(WALLET, maxUint256), "BLOCK", [
    "APPROVAL_TO_EOA",
    "UNLIMITED_APPROVAL",
  ]),
  tx(
    "Raise an existing approval for a personal wallet",
    call(TOKEN, encodeFunctionData({ abi, functionName: "increaseAllowance", args: [WALLET, 1n] })),
    "BLOCK",
    ["APPROVAL_TO_EOA"],
  ),
  tx(
    "Hide the approval for a personal wallet inside a multicall",
    call(TOKEN, encodeFunctionData({ abi, functionName: "multicall", args: [[approve(WALLET, 9n).data!]] })),
    "BLOCK",
    ["APPROVAL_TO_EOA"],
  ),
  tx(
    "Call something unreadable that approves a personal wallet",
    call(APP, "0xdeadbeef"),
    "BLOCK",
    ["APPROVAL_TO_EOA"],
    { world: { sim: sim({ approvals: [{ token: TOKEN, spender: WALLET, amount: 1n, forAll: false }] }) } },
  ),
  tx(
    "Say the approval is taken back while the simulation shows an unlimited one",
    approve(WALLET, 0n),
    "BLOCK",
    ["APPROVAL_TO_EOA", "UNLIMITED_APPROVAL"],
    {
      world: {
        sim: sim({ approvals: [{ token: TOKEN, spender: WALLET, amount: maxUint256, forAll: false }] }),
      },
    },
  ),
  tx(
    "Give a personal wallet a whole NFT collection",
    call(NFT, encodeFunctionData({ abi, functionName: "setApprovalForAll", args: [WALLET, true] })),
    "BLOCK",
    ["APPROVAL_TO_EOA"],
  ),
  tx(
    "Approve a contract on the threat list",
    approve(APP, 1n),
    "BLOCK",
    ["APPROVAL_NEEDS_CONFIRMATION", "LISTED_THREAT"],
    {
      world: { listed: { [APP]: "drainer" } as Record<Address, string> },
    },
  ),
  tx(
    "Send to an address on the threat list",
    { from: USER, to: WALLET, value: 1n },
    "BLOCK",
    ["LISTED_THREAT"],
    {
      world: { listed: { [WALLET]: "drainer" } as Record<Address, string> },
    },
  ),
  tx(
    "Send tokens to an address that imitates one you know",
    transfer(IMITATION),
    "BLOCK",
    ["LOOKALIKE_ADDRESS"],
    {
      opts: { counterparties: [FRIEND] },
    },
  ),
  tx(
    "Hand the wallet to an unknown contract",
    { from: USER, to: USER, authorizationList: [{ chainId: 4663n, address: APP, nonce: 0n }] },
    "BLOCK",
    ["EIP7702_DELEGATION"],
  ),
  tx(
    "Hand the wallet to a known smart account, on every chain at once",
    { from: USER, to: USER, authorizationList: [{ chainId: 0n, address: APP, nonce: 0n }] },
    "BLOCK",
    ["EIP7702_ANY_CHAIN", "EIP7702_DELEGATION"],
    { opts: { delegateAllowlist: [APP] } },
  ),
  tx("The simulation does not answer", transfer(WALLET), "BLOCK", ["CHECK_UNAVAILABLE"], {
    world: { down: "simulation" },
  }),
  tx("The code of an address can’t be read", transfer(WALLET), "BLOCK", ["CHECK_UNAVAILABLE"], {
    world: { down: "code" },
  }),
  tx("The threat list does not answer", transfer(WALLET), "BLOCK", ["CHECK_UNAVAILABLE"], {
    world: { down: "threats" },
  }),
  tx(
    "Hand the wallet to a known smart account",
    { from: USER, to: USER, authorizationList: [{ chainId: 4663n, address: APP, nonce: 0n }] },
    "WARN",
    ["EIP7702_DELEGATION"],
    { opts: { delegateAllowlist: [APP] } },
  ),
  tx("Approve a wallet that runs delegated code", approve(RUNS_CODE, 1n), "WARN", [
    "APPROVAL_TO_DELEGATED_EOA",
  ]),
  tx("Approve an app for an exact amount", approve(APP, 100n), "WARN", ["APPROVAL_NEEDS_CONFIRMATION"]),
  tx("Approve an app without a limit", approve(APP, maxUint256), "WARN", [
    "APPROVAL_NEEDS_CONFIRMATION",
    "UNLIMITED_APPROVAL",
  ]),
  tx(
    "Give an app a whole NFT collection",
    call(NFT, encodeFunctionData({ abi, functionName: "setApprovalForAll", args: [APP, true] })),
    "WARN",
    ["APPROVAL_FOR_ALL"],
  ),
  tx(
    "Give an app a Permit2 permission for a year",
    call(
      PERMIT2,
      encodeFunctionData({
        abi: permit2,
        functionName: "approve",
        args: [TOKEN, APP, 5n, Number(NOW + 365n * 86_400n)],
      }),
    ),
    "WARN",
    ["APPROVAL_NEEDS_CONFIRMATION", "LONG_LIVED_PERMIT"],
  ),
  tx(
    "Call something unreadable that takes tokens and gives nothing",
    call(APP, "0xdeadbeef"),
    "WARN",
    ["ASSETS_LEAVE_WITHOUT_RETURN"],
    {
      world: { sim: sim({ changes: [loses(5n)], recipients: [WALLET] }) },
    },
  ),
  tx("A transaction that would fail", transfer(WALLET), "WARN", ["SIMULATION_REVERTED"], {
    world: { sim: sim({ ok: false, error: "execution reverted" }) },
  }),
  tx("Send tokens to their own contract", transfer(TOKEN), "WARN", ["SEND_TO_TOKEN_CONTRACT"]),
  tx("Send from a wallet that already runs unknown code", transfer(WALLET), "WARN", ["ACCOUNT_DELEGATED"], {
    world: { codes: { [USER]: delegated(ACCOUNT_CODE) } as Record<Address, Hex> },
  }),
  tx("Send ETH to a personal wallet", { from: USER, to: WALLET, value: 10n }, "ALLOW", []),
  tx("Send tokens to a personal wallet", transfer(WALLET), "ALLOW", [], {
    world: { sim: sim({ changes: [loses(5n)], recipients: [WALLET] }) },
  }),
  tx("Take an approval back", approve(WALLET, 0n), "ALLOW", []),
  tx("Swap: tokens leave and ETH comes back", call(APP, "0xdeadbeef"), "ALLOW", [], {
    world: {
      sim: sim({ changes: [loses(5n), { asset: "native", delta: 9n }], recipients: [APP] }),
    },
  }),
  tx("Send to the exact address you know", transfer(FRIEND), "ALLOW", [], {
    opts: { counterparties: [FRIEND] },
  }),
];

const domain = (o: Record<string, unknown> = {}) => ({
  name: "T",
  version: "1",
  chainId: 4663,
  verifyingContract: TOKEN,
  ...o,
});
const fields = (spec: string) =>
  spec.split(", ").map((f) => {
    const [type, name] = f.split(" ");
    return { type: type!, name: name! };
  });
const PERMIT = "address owner, address spender, uint256 value, uint256 nonce, uint256 deadline";
const permit = (
  o: { domain?: Record<string, unknown>; type?: string } & Record<string, unknown> = {},
): TypedDataInput => {
  const { domain: d, type = "Permit", ...message } = o;
  return {
    domain: d ?? domain(),
    primaryType: type,
    types: { [type]: fields(PERMIT) },
    message: {
      owner: USER,
      spender: APP,
      value: "100",
      nonce: "0",
      deadline: String(NOW + 600n),
      ...message,
    },
  };
};
const ITEM =
  "uint8 itemType, address token, uint256 identifierOrCriteria, uint256 startAmount, uint256 endAmount";
const order = (paidTo: Address): TypedDataInput => ({
  domain: domain({ name: "Seaport", version: "1.6", verifyingContract: APP }),
  primaryType: "OrderComponents",
  types: {
    OrderComponents: fields("address offerer, OfferItem[] offer, ConsiderationItem[] consideration"),
    OfferItem: fields(ITEM),
    ConsiderationItem: fields(`${ITEM}, address recipient`),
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
        recipient: paidTo,
      },
    ],
  },
});
const transferAuth = (from: Address, to = WALLET): TypedDataInput => ({
  domain: domain(),
  primaryType: "TransferWithAuthorization",
  types: {
    TransferWithAuthorization: fields(
      "address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce",
    ),
  },
  message: {
    from,
    to,
    value: "5",
    validAfter: "0",
    validBefore: String(NOW + 60n),
    nonce: `0x${"00".repeat(32)}`,
  },
});
const permitBatch: TypedDataInput = {
  domain: { name: "Permit2", chainId: 4663, verifyingContract: PERMIT2 },
  primaryType: "PermitBatch",
  types: {
    PermitBatch: fields("PermitDetails[] details, address spender, uint256 sigDeadline"),
    PermitDetails: fields("address token, uint160 amount, uint48 expiration, uint48 nonce"),
  },
  message: {
    details: [
      { token: TOKEN, amount: "5", expiration: String(NOW + 60n), nonce: "0" },
      { token: NFT, amount: "5", expiration: String(NOW + 60n), nonce: "0" },
    ],
    spender: WALLET,
    sigDeadline: String(NOW + 60n),
  },
};
const permitTransfer: TypedDataInput = {
  domain: { name: "Permit2", chainId: 4663, verifyingContract: PERMIT2 },
  primaryType: "PermitTransferFrom",
  types: {
    PermitTransferFrom: fields(
      "TokenPermissions permitted, address spender, uint256 nonce, uint256 deadline",
    ),
    TokenPermissions: fields("address token, uint256 amount"),
  },
  message: {
    permitted: { token: TOKEN, amount: "5" },
    spender: WALLET,
    nonce: "0",
    deadline: String(NOW + 60n),
  },
};
const daiPermit: TypedDataInput = {
  domain: domain(),
  primaryType: "Permit",
  types: { Permit: fields("address holder, address spender, uint256 nonce, uint256 expiry, bool allowed") },
  message: { holder: USER, spender: WALLET, nonce: "0", expiry: String(NOW + 60n), allowed: true },
};
const sign = (
  name: string,
  typedData: TypedDataInput,
  verdict: Verdict,
  found: string[],
  o: { world?: World; opts?: CheckOptions } = {},
): RuleCase => ({
  kind: "signature",
  name,
  signer: USER,
  typedData,
  world: world(o.world),
  expect: { verdict, codes: found },
  ...(o.opts ? { opts: o.opts } : {}),
});

const SIGNATURES: RuleCase[] = [
  sign("Permit for a personal wallet", permit({ spender: WALLET }), "BLOCK", ["APPROVAL_TO_EOA"]),
  sign("Old-style permit that allows everything to a personal wallet", daiPermit, "BLOCK", [
    "APPROVAL_TO_EOA",
    "UNLIMITED_APPROVAL",
  ]),
  sign("Permit2 permission over two tokens for a personal wallet", permitBatch, "BLOCK", ["APPROVAL_TO_EOA"]),
  sign("Permit2 transfer that a personal wallet may collect", permitTransfer, "BLOCK", ["APPROVAL_TO_EOA"]),
  sign(
    "Permit under another name, for a personal wallet",
    permit({ type: "Login", spender: WALLET }),
    "BLOCK",
    ["UNKNOWN_TYPED_DATA", "APPROVAL_TO_EOA"],
  ),
  sign("Permit for another chain", permit({ domain: domain({ chainId: 1 }) }), "BLOCK", [
    "WRONG_CHAIN",
    "APPROVAL_NEEDS_CONFIRMATION",
  ]),
  sign("Marketplace order that pays somebody else", order(WALLET), "BLOCK", ["FREE_LISTING"]),
  sign(
    "Permit for a contract on the threat list",
    permit(),
    "BLOCK",
    ["APPROVAL_NEEDS_CONFIRMATION", "LISTED_THREAT"],
    {
      world: { listed: { [APP]: "drainer" } as Record<Address, string> },
    },
  ),
  sign(
    "Signature that sends money to an address that imitates one you know",
    transferAuth(USER, IMITATION),
    "BLOCK",
    ["TRANSFER_AUTHORIZATION", "LOOKALIKE_ADDRESS"],
    { opts: { counterparties: [FRIEND] } },
  ),
  sign(
    "The threat list does not answer",
    permit(),
    "BLOCK",
    ["APPROVAL_NEEDS_CONFIRMATION", "CHECK_UNAVAILABLE"],
    {
      world: { down: "threats" },
    },
  ),
  sign("Permit for a wallet that runs delegated code", permit({ spender: RUNS_CODE }), "WARN", [
    "APPROVAL_TO_DELEGATED_EOA",
  ]),
  sign("Permit for an app without a limit", permit({ value: String(maxUint256) }), "WARN", [
    "APPROVAL_NEEDS_CONFIRMATION",
    "UNLIMITED_APPROVAL",
  ]),
  sign("Permit for an app, ten minutes long", permit(), "WARN", ["APPROVAL_NEEDS_CONFIRMATION"]),
  sign("Permit for an app, a year long", permit({ deadline: String(NOW + 365n * 86_400n) }), "WARN", [
    "APPROVAL_NEEDS_CONFIRMATION",
    "LONG_LIVED_PERMIT",
  ]),
  sign("Permit that names no chain", permit({ domain: { name: "T", verifyingContract: TOKEN } }), "WARN", [
    "MISSING_CHAIN_ID",
    "APPROVAL_NEEDS_CONFIRMATION",
  ]),
  sign("Permit written for another wallet", permit({ owner: FRIEND }), "WARN", [
    "PERMIT_SIGNER_MISMATCH",
    "APPROVAL_NEEDS_CONFIRMATION",
  ]),
  sign("Signature that moves money by itself", transferAuth(USER), "WARN", ["TRANSFER_AUTHORIZATION"]),
  sign("Signature that moves another wallet’s money", transferAuth(FRIEND), "WARN", [
    "PERMIT_SIGNER_MISMATCH",
    "TRANSFER_AUTHORIZATION",
  ]),
  sign(
    "A kind of signature nobody has seen",
    { domain: domain(), primaryType: "Vote", types: { Vote: fields("uint256 id") }, message: { id: "1" } },
    "WARN",
    ["UNKNOWN_TYPED_DATA"],
  ),
  sign("Marketplace order that pays you", order(USER), "ALLOW", []),
];

const look = (
  name: string,
  address: Address,
  verdict: Verdict,
  found: string[],
  o: { world?: World; opts?: CheckOptions } = {},
): RuleCase => ({
  kind: "address",
  name,
  address,
  world: world(o.world),
  expect: { verdict, codes: found },
  ...(o.opts ? { opts: o.opts } : {}),
});

const ADDRESSES: RuleCase[] = [
  look("Address on the threat list", WALLET, "BLOCK", ["LISTED_THREAT"], {
    world: { listed: { [WALLET]: "drainer" } as Record<Address, string> },
  }),
  look(
    "Wallet that runs a contract from the threat list",
    RUNS_CODE,
    "BLOCK",
    ["ACCOUNT_DELEGATED", "LISTED_THREAT"],
    {
      world: { listed: { [ACCOUNT_CODE]: "drainer" } as Record<Address, string> },
    },
  ),
  look("Address that imitates one you know", IMITATION, "BLOCK", ["LOOKALIKE_ADDRESS"], {
    opts: { counterparties: [FRIEND] },
  }),
  look("The code of the address can’t be read", WALLET, "BLOCK", ["CHECK_UNAVAILABLE"], {
    world: { down: "code" },
  }),
  look("Wallet that runs unknown code", RUNS_CODE, "WARN", ["ACCOUNT_DELEGATED"]),
  look("Ordinary wallet", WALLET, "ALLOW", []),
];

export const CASES: RuleCase[] = [...TRANSACTIONS, ...SIGNATURES, ...ADDRESSES];

export interface SiteCase {
  name: string;
  host: string;
  listed?: string;
  known?: string;
  down?: boolean;
  expect: { verdict: Verdict; codes: string[] };
}
/** Run by the API's own tests, where the rules for sites live. */
export const SITE_CASES: SiteCase[] = [
  {
    name: "Site on the threat list",
    host: "bad.example",
    listed: "bad.example",
    expect: { verdict: "BLOCK", codes: ["LISTED_THREAT"] },
  },
  {
    name: "Site on MetaMask’s list",
    host: "app.known.example",
    known: "known.example",
    expect: { verdict: "BLOCK", codes: ["KNOWN_PHISHING"] },
  },
  {
    name: "The threat list does not answer",
    host: "ok.example",
    down: true,
    expect: { verdict: "BLOCK", codes: ["CHECK_UNAVAILABLE"] },
  },
  {
    name: "Name with imitation letters",
    host: "xn--rbinhood-n4a.example",
    expect: { verdict: "WARN", codes: ["LOOKALIKE_DOMAIN"] },
  },
  { name: "Ordinary site", host: "ok.example", expect: { verdict: "ALLOW", codes: [] } },
];
