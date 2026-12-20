import type { Address } from "viem";

/** USDG on Robinhood Chain, 6 decimals. */
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

/** The $NODR token. The only real one. */
export const NODR: Address = "0x3ECDEF9c4F54064Dcad8eFE55c5F06ac6130fa4A";

/** Where each version of the threat list is sealed. Nobody can change a version once it is there. */
export const REGISTRY: Address = "0xde7c0586bcb5071b217ca1914c04b6f67715cd5c";

/** Our payment contract, and the wallet that pays withdrawals. The owner's page moves money between these only. */
export const CONTRACT: Address = "0x19f300DC56414F80A57d1a3822d382a27536d46e";
export const PAYOUT: Address = "0x11B96bFA4Bdf4d8BFFfbe1845CDdE34e8eE95998";
