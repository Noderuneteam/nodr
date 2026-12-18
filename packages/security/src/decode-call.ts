import {
  decodeFunctionData,
  getAddress,
  parseAbi,
  slice,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import type { Action } from "./types.js";

export const PERMIT2 = getAddress("0x000000000022D473030F116dDEE9F6B43aC78BA3");

/** Allowances this large never run out in practice: treat them as unlimited. */
export const UNLIMITED_THRESHOLD = 2n ** 128n;
export const isUnlimited = (amount: bigint) => amount >= UNLIMITED_THRESHOLD;

const MAX_MULTICALL_DEPTH = 3;
const MAX_ACTIONS = 64;

// ERC-20 and ERC-721 share approve/transferFrom selectors; the simulation tells them apart.
const callAbi = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function increaseAllowance(address spender, uint256 addedValue)",
  "function transfer(address to, uint256 amount)",
  "function transferFrom(address from, address to, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)",
  "function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function multicall(bytes[] data)",
  "function multicall(uint256 deadline, bytes[] data)",
]);

const permit2Abi = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
const PERMIT2_APPROVE_SELECTOR = toFunctionSelector(permit2Abi[0]);

/**
 * Decode what a call does. Unknown calldata becomes a `contract_call` action: decoding never
 * throws, because a check must still run (and simulate) calls it cannot name.
 */
export function decodeCall(to: Address | undefined, value: bigint, data: Hex | undefined): Action[] {
  const actions: Action[] = [];
  if (to && value > 0n) actions.push({ kind: "native_transfer", to: getAddress(to), value });
  if (!to) return actions; // contract creation: only the simulation can say anything
  if (data && data.length >= 10) decodeInto(actions, getAddress(to), data, 0);
  return actions.slice(0, MAX_ACTIONS);
}

function decodeInto(out: Action[], to: Address, data: Hex, depth: number): void {
  if (out.length >= MAX_ACTIONS) return;
  const selector = slice(data, 0, 4);

  // Permit2-style approve is decoded on any contract: a Permit2 clone at another address
  // grants the same power, and its selector does not collide with the ERC-20 calls below.
  if (selector === PERMIT2_APPROVE_SELECTOR) {
    try {
      const { args } = decodeFunctionData({ abi: permit2Abi, data });
      const [token, spender, amount, expiration] = args;
      out.push({
        kind: "permit2_approve",
        token: getAddress(token),
        via: to,
        spender: getAddress(spender),
        amount,
        expiration: BigInt(expiration),
        unlimited: isUnlimited(amount),
      });
      return;
    } catch {
      // other Permit2 functions fall through to a generic call
    }
  }

  let decoded;
  try {
    decoded = decodeFunctionData({ abi: callAbi, data });
  } catch {
    out.push({ kind: "contract_call", to, selector });
    return;
  }

  switch (decoded.functionName) {
    case "approve":
    case "increaseAllowance": {
      const [spender, amount] = decoded.args;
      out.push({
        kind: "token_approve",
        token: to,
        spender: getAddress(spender),
        amount,
        unlimited: isUnlimited(amount),
      });
      return;
    }
    case "transfer": {
      const [recipient, amount] = decoded.args;
      out.push({ kind: "token_transfer", token: to, to: getAddress(recipient), amount });
      return;
    }
    case "transferFrom":
    case "safeTransferFrom":
    case "safeBatchTransferFrom": {
      const [from, recipient] = decoded.args as unknown as [Address, Address, ...unknown[]];
      // ERC-1155 single transfer: (from, to, id, amount, data). Batch amounts come from the simulation.
      const args = decoded.args as readonly unknown[];
      const amount =
        decoded.functionName === "safeBatchTransferFrom"
          ? 0n
          : args.length === 5
            ? (args[3] as bigint)
            : (args[2] as bigint);
      out.push({
        kind: "token_transfer_from",
        token: to,
        from: getAddress(from),
        to: getAddress(recipient),
        amount,
      });
      return;
    }
    case "setApprovalForAll": {
      const [operator, approved] = decoded.args;
      out.push({ kind: "approval_for_all", token: to, operator: getAddress(operator), approved });
      return;
    }
    case "permit": {
      const [owner, spender, amount, deadline] = decoded.args;
      out.push({
        kind: "erc2612_permit",
        token: to,
        owner: getAddress(owner),
        spender: getAddress(spender),
        amount,
        deadline,
        unlimited: isUnlimited(amount),
      });
      return;
    }
    case "transferWithAuthorization":
    case "receiveWithAuthorization": {
      const [from, recipient, amount, , validBefore] = decoded.args;
      out.push({
        kind: "eip3009_transfer",
        token: to,
        from: getAddress(from),
        to: getAddress(recipient),
        value: amount,
        validBefore,
        receive: decoded.functionName === "receiveWithAuthorization",
      });
      return;
    }
    case "multicall": {
      // Only self-multicalls are decoded: the inner calls run against the same contract.
      const inner = (decoded.args.length === 2 ? decoded.args[1] : decoded.args[0]) as readonly Hex[];
      if (depth >= MAX_MULTICALL_DEPTH) {
        out.push({ kind: "contract_call", to, selector });
        return;
      }
      for (const call of inner) {
        if (call.length >= 10) decodeInto(out, to, call, depth + 1);
      }
      return;
    }
  }
}
