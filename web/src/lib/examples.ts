import { getAddress } from "viem";
import type { CheckResult } from "./api";
import { USDG } from "./chain";
import type { Request } from "./detect";

const YOU = getAddress("0x2222222222222222222222222222222222222222");
const STRANGER = getAddress("0x1111111111111111111111111111111111111111");
/** The WETH/USDG pool: a sender that really holds USDG, so the payment succeeds in simulation. */
const HOLDER = getAddress("0x69BfaF19C9f377BB306a89aEd9F6B07e2c1a8d9a");
const word = (hex: string) => hex.replace("0x", "").toLowerCase().padStart(64, "0");

export interface Example {
  label: string;
  paste: string;
}

const permit = {
  domain: { name: "Permit2", chainId: 4663, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" },
  types: {
    EIP712Domain: [
      { name: "name", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ],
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
  primaryType: "PermitSingle",
  message: {
    details: {
      token: USDG,
      amount: "1461501637330902918203684832716283019655932542975",
      expiration: "281474976710655",
      nonce: "0",
    },
    spender: STRANGER,
    sigDeadline: "9999999999",
  },
};

const approveData = `0x095ea7b3${word(STRANGER)}${"f".repeat(64)}`;
const transferData = `0xa9059cbb${word("0x8366a39CC670B4001A1121B8F6A443A643e40951")}${word("f4240")}`;

/** Each of these runs a real check when pressed. */
export const EXAMPLES: Example[] = [
  {
    label: "An unlimited approval",
    paste: JSON.stringify({ from: YOU, to: USDG, data: approveData }, null, 1),
  },
  {
    label: "A Permit2 signature",
    paste: JSON.stringify({ method: "eth_signTypedData_v4", params: [YOU, permit] }, null, 1),
  },
  { label: "A copycat link", paste: "https://xn--robinhod-0vb.com/claim" },
  {
    label: "A normal payment",
    paste: JSON.stringify({ from: HOLDER, to: USDG, data: transferData }, null, 1),
  },
];

/** Shown before anyone pastes anything: a real answer recorded from the live checker. */
export const RECORDED: { request: Request; result: CheckResult; block: string } = {
  request: { kind: "tx", tx: { from: YOU, to: USDG, data: approveData } },
  block: "140,886,709",
  result: {
    verdict: "BLOCK",
    findings: [
      {
        code: "APPROVAL_TO_EOA",
        severity: "block",
        message: `This gives ${STRANGER}, a personal wallet rather than an app contract, the right to move your tokens. Drainers use exactly this.`,
        evidence: { token: USDG, spender: STRANGER },
      },
      {
        code: "UNLIMITED_APPROVAL",
        severity: "warn",
        message: `The allowance for ${STRANGER} is unlimited: it can take your whole balance of ${USDG}.`,
        evidence: { token: USDG, spender: STRANGER },
      },
    ],
    actions: [
      {
        kind: "token_approve",
        token: USDG,
        spender: STRANGER,
        amount: (2n ** 256n - 1n).toString(),
        unlimited: true,
      },
    ],
    simulation: { ok: true, changes: [], blockNumber: "140886709" },
  },
};
