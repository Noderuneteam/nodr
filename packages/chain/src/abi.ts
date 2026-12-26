import { parseAbi } from "viem";

export const erc20TransferEvent = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const erc20ApprovalEvent = parseAbi([
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);

/** EIP-3009 functions and events as implemented by USDG. */
export const eip3009Abi = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
]);

export const uniswapV3PoolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)",
]);

/**
 * Noderune PaymentReceiver (contracts/src/PaymentReceiver.sol): emits one event per ETH
 * payment so deposits are credited from logs. USDG is paid to the same address.
 */
export const paymentReceiverAbi = parseAbi([
  "event EthReceived(address indexed payer, address indexed beneficiary, uint256 amount)",
  "function payFor(address beneficiary) payable",
  "function withdraw(address to, uint256 amount)",
  "function withdrawToken(address token, address to, uint256 amount)",
  "function owner() view returns (address)",
]);

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;
