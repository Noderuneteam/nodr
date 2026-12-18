import { getAddress, numberToHex, type Address, type Hex, type PublicClient, zeroAddress } from "viem";
import type { ApprovalChange, AssetChange, AssetKey, SimCall, SimulationResult } from "./types.js";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const APPROVAL_FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
/** Permit2 Approval(owner, token, spender, amount, expiration): not the ERC-20 Approval topic. */
const PERMIT2_APPROVAL = "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b";
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
/** eth_simulateV1 with traceTransfers reports native transfers as ERC-20 logs from this address. */
const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

const MAX_LOGS = 2_000;

export interface RawLog {
  address: Hex;
  topics: Hex[];
  data: Hex;
}

export interface RawCallResult {
  status: Hex;
  gasUsed?: Hex;
  logs?: RawLog[];
  error?: { message?: string; data?: Hex };
}

const topicAddress = (t: Hex | undefined): Address | null =>
  t && t.length === 66 ? getAddress(`0x${t.slice(26)}`) : null;
const word = (data: Hex, i: number): bigint | null => {
  const start = 2 + i * 64;
  if (data.length < start + 64) return null;
  return BigInt(`0x${data.slice(start, start + 64)}`);
};

/** Turn the logs of one simulated call into balance and approval changes for `account`. */
export function summarizeLogs(
  account: Address,
  result: RawCallResult,
  blockNumber?: bigint,
): SimulationResult {
  const me = getAddress(account);
  const deltas = new Map<AssetKey, AssetChange>();
  const approvals: ApprovalChange[] = [];
  const recipients = new Set<Address>();

  const add = (asset: AssetKey, delta: bigint, token?: Address, tokenId?: bigint) => {
    const cur = deltas.get(asset);
    if (cur) cur.delta += delta;
    else
      deltas.set(asset, {
        asset,
        delta,
        ...(token ? { token } : {}),
        ...(tokenId !== undefined ? { tokenId } : {}),
      });
  };
  const move = (
    asset: AssetKey,
    from: Address,
    to: Address,
    amount: bigint,
    token?: Address,
    tokenId?: bigint,
  ) => {
    if (from === me && to !== me) {
      add(asset, -amount, token, tokenId);
      recipients.add(to);
    } else if (to === me && from !== me) {
      add(asset, amount, token, tokenId);
    }
  };

  for (const log of (result.logs ?? []).slice(0, MAX_LOGS)) {
    const [t0, t1, t2, t3] = log.topics;
    const emitter = log.address.toLowerCase();
    if (t0 === TRANSFER) {
      const from = topicAddress(t1);
      const to = topicAddress(t2);
      if (!from || !to) continue;
      if (emitter === NATIVE) {
        const v = word(log.data, 0);
        if (v !== null) move("native", from, to, v);
      } else if (log.topics.length === 4 && t3) {
        const token = getAddress(log.address);
        const id = BigInt(t3);
        move(`nft:${token.toLowerCase()}:${id}`, from, to, 1n, token, id);
      } else {
        const v = word(log.data, 0);
        const token = getAddress(log.address);
        if (v !== null) move(`erc20:${token.toLowerCase()}`, from, to, v, token);
      }
    } else if (t0 === TRANSFER_SINGLE) {
      const from = topicAddress(t2);
      const to = topicAddress(t3);
      const id = word(log.data, 0);
      const v = word(log.data, 1);
      if (!from || !to || id === null || v === null) continue;
      const token = getAddress(log.address);
      move(`nft:${token.toLowerCase()}:${id}`, from, to, v, token, id);
    } else if (t0 === TRANSFER_BATCH) {
      // Batches are counted by the addresses involved; exact ids need full ABI decoding.
      const from = topicAddress(t2);
      const to = topicAddress(t3);
      if (from === me && to && to !== me) recipients.add(to);
      if (from === me && to !== me)
        add(`nft:${getAddress(log.address).toLowerCase()}:batch`, -1n, getAddress(log.address));
    } else if (t0 === APPROVAL) {
      const owner = topicAddress(t1);
      const spender = topicAddress(t2);
      if (owner !== me || !spender) continue;
      const token = getAddress(log.address);
      if (log.topics.length === 4 && t3) {
        // One NFT. Approving the zero address takes an earlier approval back.
        approvals.push({
          token,
          spender,
          amount: spender === zeroAddress ? 0n : 1n,
          tokenId: BigInt(t3),
          forAll: false,
        });
        continue;
      }
      const amount = word(log.data, 0);
      if (amount === null) continue;
      approvals.push({ token, spender, amount, forAll: false });
    } else if (t0 === PERMIT2_APPROVAL) {
      const owner = topicAddress(t1);
      const token = topicAddress(t2);
      const spender = topicAddress(t3);
      const amount = word(log.data, 0);
      if (owner !== me || !token || !spender || amount === null) continue;
      approvals.push({ token, spender, amount, forAll: false });
    } else if (t0 === APPROVAL_FOR_ALL) {
      const owner = topicAddress(t1);
      const operator = topicAddress(t2);
      const approved = word(log.data, 0);
      if (owner !== me || !operator || approved === null) continue;
      approvals.push({ token: getAddress(log.address), spender: operator, amount: approved, forAll: true });
    }
  }

  const ok = result.status === "0x1";
  return {
    ok,
    ...(ok ? {} : { error: (result.error?.message ?? "execution reverted").slice(0, 200) }),
    changes: [...deltas.values()].filter((c) => c.delta !== 0n),
    approvals,
    recipients: [...recipients],
    ...(result.gasUsed ? { gasUsed: BigInt(result.gasUsed) } : {}),
    ...(blockNumber !== undefined ? { blockNumber } : {}),
  };
}

/** Simulate one call at the latest block with eth_simulateV1, without signature or nonce checks. */
export async function simulateWithRpc(client: PublicClient, call: SimCall): Promise<SimulationResult> {
  const blocks = (await client.request({
    method: "eth_simulateV1",
    params: [
      {
        blockStateCalls: [
          {
            calls: [
              {
                from: call.from,
                ...(call.to ? { to: call.to } : {}),
                ...(call.value ? { value: numberToHex(call.value) } : {}),
                ...(call.data ? { input: call.data } : {}),
              },
            ],
          },
        ],
        traceTransfers: true,
        validation: false,
      },
      "latest",
    ],
  } as never)) as unknown as { number?: Hex; calls?: RawCallResult[] }[];

  const block = blocks?.[0];
  const result = block?.calls?.[0];
  if (!result || typeof result.status !== "string") throw new Error("eth_simulateV1 returned no call result");
  return summarizeLogs(call.from, result, block.number ? BigInt(block.number) : undefined);
}
