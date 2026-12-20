/**
 * Every rule that can change a verdict, in the words of the public guide. The guide at /docs/rules is
 * built from this list, and cases.test.ts fails when the engine can say something that is not in it.
 */
export interface Rule {
  code: string;
  /** "BLOCK or WARN" depends on the condition described in `when`. */
  gives: "BLOCK" | "WARN" | "BLOCK or WARN";
  applies: ("transaction" | "signature" | "address" | "site")[];
  when: string;
}

export const RULES: Rule[] = [
  {
    code: "CHECK_UNAVAILABLE",
    gives: "BLOCK",
    applies: ["transaction", "signature", "address", "site"],
    when: "The simulation, the code of an address or the threat list could not be read, or the request touches more than 24 addresses.",
  },
  {
    code: "LISTED_THREAT",
    gives: "BLOCK",
    applies: ["transaction", "signature", "address", "site"],
    when: "An address the request pays, approves, calls or hands control to is on the threat list. For a site: its name or a parent name is.",
  },
  {
    code: "KNOWN_PHISHING",
    gives: "BLOCK",
    applies: ["site"],
    when: "The site or a parent name is on MetaMask’s public phishing list and not cleared there by name.",
  },
  {
    code: "LOOKALIKE_ADDRESS",
    gives: "BLOCK",
    applies: ["transaction", "signature", "address"],
    when: "The request sends to an address whose first 4 and last 4 characters match one you know, and the rest does not.",
  },
  {
    code: "APPROVAL_TO_EOA",
    gives: "BLOCK",
    applies: ["transaction", "signature"],
    when: "A permission above zero goes to an address without code. Both the request and the simulation are read, and the wider of the two counts.",
  },
  {
    code: "EIP7702_DELEGATION",
    gives: "BLOCK or WARN",
    applies: ["transaction"],
    when: "The wallet is handed to a contract. BLOCK when the contract is not on our short list of known smart accounts, WARN when it is.",
  },
  {
    code: "EIP7702_ANY_CHAIN",
    gives: "BLOCK",
    applies: ["transaction"],
    when: "The authorization carries chain ID 0, which makes it valid on every chain.",
  },
  {
    code: "WRONG_CHAIN",
    gives: "BLOCK",
    applies: ["signature"],
    when: "The signature names a chain other than 4663.",
  },
  {
    code: "FREE_LISTING",
    gives: "BLOCK",
    applies: ["signature"],
    when: "A marketplace order offers items and no part of the payment goes to the person signing.",
  },
  {
    code: "APPROVAL_TO_DELEGATED_EOA",
    gives: "WARN",
    applies: ["transaction", "signature"],
    when: "A permission above zero goes to a personal wallet that runs delegated code.",
  },
  {
    code: "APPROVAL_FOR_ALL",
    gives: "WARN",
    applies: ["transaction"],
    when: "A contract may move every item of a collection.",
  },
  {
    code: "APPROVAL_NEEDS_CONFIRMATION",
    gives: "WARN",
    applies: ["transaction", "signature"],
    when: "Any other permission above zero to a contract.",
  },
  {
    code: "UNLIMITED_APPROVAL",
    gives: "WARN",
    applies: ["transaction", "signature"],
    when: "The amount is 2^128 or more.",
  },
  {
    code: "LONG_LIVED_PERMIT",
    gives: "WARN",
    applies: ["transaction", "signature"],
    when: "The permission is valid for more than 30 days.",
  },
  {
    code: "TRANSFER_AUTHORIZATION",
    gives: "WARN",
    applies: ["signature"],
    when: "The signature itself moves money (EIP-3009).",
  },
  {
    code: "PERMIT_SIGNER_MISMATCH",
    gives: "WARN",
    applies: ["signature"],
    when: "The permission or transfer is written for a wallet other than the one signing.",
  },
  {
    code: "MISSING_CHAIN_ID",
    gives: "WARN",
    applies: ["signature"],
    when: "The signature names no chain.",
  },
  {
    code: "UNKNOWN_TYPED_DATA",
    gives: "WARN",
    applies: ["signature"],
    when: "The kind of signature is not one the rules can read, or a known kind under another name or contract.",
  },
  {
    code: "ASSETS_LEAVE_WITHOUT_RETURN",
    gives: "WARN",
    applies: ["transaction"],
    when: "In the simulation something leaves that the request does not plainly say, and nothing comes in.",
  },
  {
    code: "SIMULATION_REVERTED",
    gives: "WARN",
    applies: ["transaction"],
    when: "The transaction fails in the simulation.",
  },
  {
    code: "SEND_TO_TOKEN_CONTRACT",
    gives: "WARN",
    applies: ["transaction"],
    when: "Tokens are sent to their own contract.",
  },
  {
    code: "ACCOUNT_DELEGATED",
    gives: "WARN",
    applies: ["transaction", "address"],
    when: "The wallet already runs code from a contract that is not on our short list.",
  },
  {
    code: "LOOKALIKE_DOMAIN",
    gives: "WARN",
    applies: ["site"],
    when: "Part of the name is written in non-Latin letters (xn--).",
  },
];
