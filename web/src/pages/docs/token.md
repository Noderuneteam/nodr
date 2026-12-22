---
layout: ../../layouts/Docs.astro
title: "The $NODR token"
description: "The one real contract address of $NODR, what its code can and can’t do, and how to check it yourself."
---

> There is one $NODR, on Robinhood Chain: `0x3ECDEF9c4F54064Dcad8eFE55c5F06ac6130fa4A`. **Any other address with this name is a copy.** Compare every character before you trade.

## The facts

| What     | Value                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------- |
| Name     | Noderune                                                                                        |
| Ticker   | NODR                                                                                            |
| Network  | Robinhood Chain, chain ID 4663                                                                  |
| Supply   | 1,000,000,000, all of it made in the launch transaction                                         |
| Decimals | 18                                                                                              |
| Launch   | [Its page on Pons](https://ponsfamily.com/launchpad/0x3ecdef9c4f54064dcad8efe55c5f06ac6130fa4a) |

We read these from the contract itself.

## What its code can’t do

- Nobody can make more of it. The contract has no function for that.
- Nobody can pause it or block a wallet from selling. It has no owner function at all.
- Holders can burn their own tokens, which lowers the supply for good.

This says nothing about the price. A token can have clean code and still lose all its value.

## How it launched and how it trades

Everything here is on chain, so you can check it yourself. The balances are from 23 December 2026.

- **Launch wallet:** `0x136b3b0a1bd3d5e15668c599646c71388676d0f1`. It bought 17,449,621 NODR in the launch transaction and has never sold any into the pool.
- **What it did with them:** it [burned 11,449,621](https://robinhoodchain.blockscout.com/tx/0x262987dadf8e5896ddaf7ec3f46f1f7a734fe64d91b0c4faf0dd4da75dca9a31) and [sent 6,000,000](https://robinhoodchain.blockscout.com/tx/0x9124fa8ae5c3ca468444964b9165171b58ef905bee58cde8b524297a91b6b7cf) to another wallet, which still held them. The launch wallet itself holds none.
- **Fee on trades:** the token has no tax in its own code. The launch on Pons is set to pay 1.95% of each trade to the launch wallet.
- **Liquidity:** the main pool is on Uniswap v4, against ETH. Its position is held by a Pons contract, not by a wallet of ours.
- **Other pools:** anyone can open a pool for any token. Three tiny ones with fees above 80% exist for $NODR. If a swap shows a price far below the market, don’t sign it.

## What holding it does here

Every tool works without $NODR. Checks are free for everyone, and machines are paid in ETH or USDG. Holders get a little more:

|                   | Everyone     | Holders                               |
| ----------------- | ------------ | ------------------------------------- |
| Renting a machine | Listed price | 10% off, but never below our own cost |
| Private AI        | 30 answers   | 150 answers a day                     |

You count as a holder when your wallet held **1,000,000 NODR on average over the last 7 days**. We look about once an hour, at a moment nobody can predict, so buying for an hour does nothing. Hold twice as much and you get there in half the time.

1. [Sign in](/docs/pay) with the wallet that holds your $NODR. We only look at wallets that are signed in.
2. Leave the tokens where they are. You never send, lock or approve anything for this.
3. [$NODR in the app](/app#nodr) shows your average, what you hold now and what is still missing.

We may change these numbers. This page always shows the current ones.

## Stay out of traps

- Another token called NODR was made on Pons on 21 December: `0x9e0ae053d36618e793e10e1907d1fbd55874a648`. It is not ours. Don’t buy it.
- We never send you $NODR out of the blue, and there is no page here where you claim it.
- We never message you first about it. Someone who does is not us.
- If a site asks you to sign something to receive $NODR, paste the request into [Check](/check) first.
