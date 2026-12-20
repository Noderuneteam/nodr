import { parseAbi, type Address } from "viem";

/** contracts/src/AgentWallet.sol: a person's wallet that a program can pay from, inside limits. */
export const agentWalletAbi = parseAbi([
  "function owner() view returns (address)",
  "function guard() view returns (address)",
  "function agent() view returns (address)",
  "function agentUntil() view returns (uint64)",
  "function listedOnly() view returns (bool)",
  "function nonce() view returns (uint256)",
  "function limits(address token) view returns (uint128 perPayment, uint128 perDay)",
  "function leftToday(address token) view returns (uint256)",
  "function listed(address recipient) view returns (bool)",
  "function pay(address token, address to, uint256 amount, uint256 deadline, bytes guardSignature)",
  "struct Limit { uint128 perPayment; uint128 perDay; }",
  "function setUp(address agent, uint64 until, uint256 agentGas, address[] tokens, Limit[] newLimits) payable",
  "function setAgent(address agent, uint64 until)",
  "function setLimit(address token, uint128 perPayment, uint128 perDay)",
  "function setListedOnly(bool listedOnly)",
  "function setRecipient(address recipient, bool allowed)",
  "function setGuard(address guard)",
  "function withdraw(address token, address to, uint256 amount)",
  "event Paid(address indexed token, address indexed to, uint256 amount, uint256 nonce)",
  "error NotOwner()",
  "error NotAgent()",
  "error AgentExpired()",
  "error ZeroAddress()",
  "error ZeroAmount()",
  "error BadLimit()",
  "error SignatureExpired()",
  "error BadGuardSignature()",
  "error OverPaymentLimit(uint256 limit)",
  "error OverDailyLimit(uint256 left)",
  "error RecipientNotListed()",
  "error TransferFailed()",
]);

export const agentWalletFactoryAbi = parseAbi([
  "function create() returns (address wallet)",
  "function guard() view returns (address)",
  "function walletOf(address owner) view returns (address)",
  "function isWallet(address wallet) view returns (bool)",
  "event Created(address indexed owner, address wallet)",
  "error AlreadyCreated(address wallet)",
]);

export interface AgentPayment {
  agent: Address;
  /** The zero address stands for ETH. */
  token: Address;
  to: Address;
  amount: bigint;
  nonce: bigint;
  deadline: bigint;
}

/** What the guard signs (EIP-712). Must match AgentWallet.paymentDigest. */
export const agentPaymentTypedData = (chainId: number, wallet: Address, message: AgentPayment) =>
  ({
    domain: { name: "Noderune Agent Wallet", version: "1", chainId, verifyingContract: wallet },
    types: {
      Payment: [
        { name: "agent", type: "address" },
        { name: "token", type: "address" },
        { name: "to", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Payment",
    message,
  }) as const;
