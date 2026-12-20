export * from "./types.js";
export { RULES, type Rule } from "./rules.js";
export { classifyCode, findLookalike } from "./address.js";
export { decodeCall, isUnlimited, PERMIT2, UNLIMITED_THRESHOLD } from "./decode-call.js";
export {
  decodeTypedData,
  TypedDataError,
  type DecodedTypedData,
  type TypedDataInput,
} from "./decode-typed.js";
export { simulateWithRpc, summarizeLogs, type RawCallResult, type RawLog } from "./simulate.js";
export {
  checkAddress,
  checkTransaction,
  checkTypedData,
  verdictOf,
  type EngineDeps,
  type TxInput,
} from "./engine.js";
