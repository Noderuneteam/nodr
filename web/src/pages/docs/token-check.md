---
layout: ../../layouts/Docs.astro
title: "Check a token before you buy"
description: "What the token check tests, what its three answers mean, and what no test can tell you."
---

Open [Token check](/token-check) and paste the token’s address. You need no account and no wallet, and it is free.

## What the answer means

| Answer            | What it means                                                                           |
| ----------------- | --------------------------------------------------------------------------------------- |
| **No trap found** | It could be bought and sold, and we saw nothing that changes the rules later            |
| **Be careful**    | It has something you should know first, or a part of the test was not possible          |
| **Don’t buy it**  | It could not be sold, takes half of a trade or more, borrows a name or is a listed scam |

The reasons stand below the answer.

## How we test the sale

Everything happens in a simulation of the newest block. Nothing is bought, and nothing is sent.

1. We ask Uniswap’s own contracts for the markets of the token and take the one that holds most of it.
2. A new random wallet gets some of the token from that market.
3. An hour later on the simulated clock, it sends a part back, once by itself and once the way most apps do it, through Permit2.
4. Up to four recent holders try the same with a part of what they hold.
5. If it trades on Uniswap v4, another new wallet buys it there for a few dollars through Uniswap’s own router and sells it again an hour later. The page says what both together cost.

We count what really arrives. A token that says “done” and moves nothing fails the test.

A clever token can try to notice that it is being tested. So we also look for a sale that really happened, and count it only if the market’s own record says that this token was sold.

## Who can change the rules

We read the code for functions that make new tokens, stop transfers, block wallets, change what a trade costs or limit how much you can sell. If the owner has given up control, those can’t be used any more. If the code itself can be swapped, everything above can change.

Large, honest tokens have such functions too. Stock Tokens and USDG are run by companies that can change them. The question is whether you trust the one who can.

## What it doesn’t show

- **The price.** A token that can be sold can still fall to nothing.
- **How much the market can take.** Selling a lot at once can move the price far against you.
- **What a large trade costs.** Our trade is small. For $NODR the fee of its market is described [here](/docs/token).
- **Every market.** Uniswap v4 lets a market have code of its own, which can take a fee or refuse a sale. We try up to three markets where it was traded lately. The deepest one counts, unless most of the token is in a plain market. You get a warning if another one is a trap. The page says so when we could not try one with code of its own.
- **Markets outside Uniswap.** If a token trades only somewhere else, the page says that we could not test it.

## What we keep

Nothing about you. The answer for a token stays in memory for a minute, so that many people can ask about the same one.

Your agent can ask too: see [Let an agent check first](/docs/check-api).
