import type { Address, Hex } from "viem";

export type Severity = "info" | "warn" | "block";
export type Verdict = "ALLOW" | "WARN" | "BLOCK";

export type FindingCode =
  // Engine
  | "CHECK_UNAVAILABLE"
  | "SIMULATION_REVERTED"
  // Approvals and permits
  | "APPROVAL_TO_EOA"
  | "APPROVAL_TO_DELEGATED_EOA"
  | "UNLIMITED_APPROVAL"
  | "APPROVAL_NEEDS_CONFIRMATION"
  | "APPROVAL_FOR_ALL"
  | "LONG_LIVED_PERMIT"
  | "PERMIT_SIGNER_MISMATCH"
  // Typed data
  | "WRONG_CHAIN"
  | "MISSING_CHAIN_ID"
  | "UNKNOWN_TYPED_DATA"
  | "FREE_LISTING"
  | "TRANSFER_AUTHORIZATION"
  // EIP-7702
  | "EIP7702_DELEGATION"
  | "EIP7702_ANY_CHAIN"
  | "ACCOUNT_DELEGATED"
  // Addresses
  | "LISTED_THREAT"
  | "LOOKALIKE_ADDRESS"
  | "LOOKALIKE_DOMAIN"
  | "KNOWN_PHISHING"
  | "SEND_TO_TOKEN_CONTRACT"
  // Simulation outcome
  | "ASSETS_LEAVE_WITHOUT_RETURN"
  // Pasted text (Security AI scan rules)
  | "SECRET_DETECTED"
  | "ASKS_FOR_SECRET"
  | "WALLET_VALIDATION_SCAM"
  | "FAKE_SUPPORT"
  | "AIRDROP_CLAIM_LINK"
  | "DOUBLING_SCHEME"
  | "URGENCY";

export interface Finding {
  code: FindingCode;
  severity: Severity;
  message: string;
  evidence?: Record<string, string>;
}

export type AddressKind = "eoa" | "delegated" | "contract";

export interface AddressInfo {
  address: Address;
  kind: AddressKind;
  /** Target of an EIP-7702 delegation designator (0xef0100 || address). */
  delegate?: Address;
}

/** What a transaction or signature would let happen, decoded without executing anything. */
export type Action =
  | { kind: "native_transfer"; to: Address; value: bigint }
  | { kind: "token_transfer"; token: Address; to: Address; amount: bigint }
  | { kind: "token_transfer_from"; token: Address; from: Address; to: Address; amount: bigint }
  | { kind: "token_approve"; token: Address; spender: Address; amount: bigint; unlimited: boolean }
  | { kind: "approval_for_all"; token: Address; operator: Address; approved: boolean }
  | {
      kind: "permit2_approve";
      via: Address;
      token: Address;
      spender: Address;
      amount: bigint;
      expiration: bigint;
      unlimited: boolean;
    }
  | {
      kind: "erc2612_permit";
      token: Address;
      owner: Address;
      spender: Address;
      amount: bigint;
      deadline: bigint;
      unlimited: boolean;
    }
  | {
      kind: "permit2_allowance";
      spender: Address;
      sigDeadline: bigint;
      details: { token: Address; amount: bigint; expiration: bigint; unlimited: boolean }[];
    }
  | {
      kind: "permit2_transfer";
      spender: Address;
      deadline: bigint;
      permitted: { token: Address; amount: bigint }[];
    }
  | {
      kind: "eip3009_transfer";
      token: Address;
      from: Address;
      to: Address;
      value: bigint;
      validBefore: bigint;
      receive: boolean;
    }
  | { kind: "seaport_order"; offerer: Address; offerItems: number; considerationToOfferer: number }
  | { kind: "eip7702_delegation"; chainId: bigint; delegate: Address; nonce: bigint }
  | { kind: "contract_call"; to: Address; selector: Hex | null };

export type AssetKey = `native` | `erc20:${string}` | `nft:${string}:${string}`;

export interface AssetChange {
  asset: AssetKey;
  /** Token contract; absent for the native coin. */
  token?: Address;
  tokenId?: bigint;
  /** Signed change for the checked account: negative = leaves the account. */
  delta: bigint;
  /** ERC-8056 display multiplier (1e18 = 1.0), when the token reports one. */
  uiMultiplier?: bigint;
}

export interface ApprovalChange {
  token: Address;
  spender: Address;
  /** Allowance set (ERC-20), or 1/0 for one NFT and for approval-for-all. */
  amount: bigint;
  /** The NFT approved (ERC-721). */
  tokenId?: bigint;
  forAll: boolean;
}

export interface SimulationResult {
  ok: boolean;
  /** Revert reason or error text when ok is false. */
  error?: string;
  changes: AssetChange[];
  approvals: ApprovalChange[];
  /** Addresses that received anything that left the account. */
  recipients: Address[];
  gasUsed?: bigint;
  blockNumber?: bigint;
}

export interface CheckResult {
  verdict: Verdict;
  findings: Finding[];
  actions: Action[];
  simulation?: SimulationResult;
  /** Exact fingerprint of what was checked, for sealed approvals. */
  fingerprint?: Hex;
}

export interface SimCall {
  from: Address;
  to?: Address;
  value?: bigint;
  data?: Hex;
}

/** Chain reads the engine needs. Every method may throw; the engine turns throws into BLOCK. */
export interface SecurityChain {
  chainId: number;
  getCode(address: Address): Promise<Hex | undefined>;
  simulate(call: SimCall): Promise<SimulationResult>;
  /** ERC-8056 uiMultiplier(), or null when the token has none. Must not throw for plain tokens. */
  uiMultiplier?(token: Address): Promise<bigint | null>;
}

/** Collective Immunity lookup. Returns the reason for each listed address. */
export interface ThreatLookup {
  listedAddresses(addresses: Address[]): Promise<Map<Address, string>>;
}

export interface CheckOptions {
  /** Addresses the user has dealt with before, for look-alike detection. */
  counterparties?: Address[];
  /** EIP-7702 delegates considered safe. Anything else is blocked. */
  delegateAllowlist?: Address[];
}
