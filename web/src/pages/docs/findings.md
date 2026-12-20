---
layout: ../../layouts/Docs.astro
title: "Every warning explained"
description: "The full set of rules behind BLOCK and WARN. The code under each name is what our API calls it."
---

## Permissions to move your tokens

### Given to a personal wallet

`APPROVAL_TO_EOA` gives BLOCK. Real apps use contracts. A stranger’s ordinary wallet has no honest reason to move your tokens.

### Given to a wallet that runs code

`APPROVAL_TO_DELEGATED_EOA` gives WARN. The receiver is a personal wallet with delegated code. There are honest uses, but few of them ask for your tokens.

### Unlimited amount

`UNLIMITED_APPROVAL` gives WARN. It covers all you have now and all you add later. Edit the amount to what you need.

### A whole collection

`APPROVAL_FOR_ALL` gives WARN. Marketplaces ask for this when you list an item. Be careful with anyone else who does.

### Any other approval

`APPROVAL_NEEDS_CONFIRMATION` gives WARN. Nothing is wrong in itself. Make sure you know the app.

### Lasts longer than 30 days

`LONG_LIVED_PERMIT` gives WARN. The longer a permission lives, the more chances there are to misuse it.

## Signatures

### For a different chain

`WRONG_CHAIN` gives BLOCK. You are looking at Robinhood Chain while the signature takes assets somewhere else.

### Names no chain

`MISSING_CHAIN_ID` gives WARN. It might be used again on another chain.

### Gives your items away

`FREE_LISTING` gives BLOCK. It is a marketplace order in which nothing pays you.

### Sends money when someone else submits it

`TRANSFER_AUTHORIZATION` gives WARN. Normal for payments without gas. Check the amount and who receives it.

### Belongs to a different wallet

`PERMIT_SIGNER_MISMATCH` gives WARN. The permission names someone other than the wallet that signs.

### Not recognised

`UNKNOWN_TYPED_DATA` gives WARN. We can’t tell you what it allows, so we don’t pretend to.

## Control of your account

### Hands over your wallet

`EIP7702_DELEGATION` gives BLOCK for a contract we don’t recognise, and WARN for a known smart-account contract.

### Valid on every chain

`EIP7702_ANY_CHAIN` gives BLOCK. One signature, every network you use.

### Your wallet already runs someone’s code

`ACCOUNT_DELEGATED` gives WARN. If you didn’t set it up yourself, move your assets to a new wallet now.

## Addresses and sites

### On the threat list

`LISTED_THREAT` gives BLOCK. It was reported here and confirmed by a person, or it uses Robinhood’s name and is on MetaMask’s phishing list. The reason on [the list](/threat-list#live) says which.

### On MetaMask’s list of phishing sites

`KNOWN_PHISHING` gives BLOCK. The site, or the site it belongs to, is on MetaMask’s public list. We keep a copy on our own server and refresh it every six hours. If it blocks a site you trust, tell [MetaMask’s list](https://github.com/MetaMask/eth-phishing-detect), because that is where it has to be fixed.

### A lookalike of an address you know

`LOOKALIKE_ADDRESS` gives BLOCK. It needs to know which addresses you use, so it only works when those are supplied with the check.

### A site with imitation letters

`LOOKALIKE_DOMAIN` gives WARN. The name contains non-Latin letters. That is normal for some languages, and a favourite trick for copying brands.

### Tokens sent to their own contract

`SEND_TO_TOKEN_CONTRACT` gives WARN. A common mistake. The tokens are usually lost.

## What the simulation showed

### Something leaves, nothing returns

`ASSETS_LEAVE_WITHOUT_RETURN` gives WARN. Right for a payment, wrong for a swap, a claim or a “verification”.

### It would fail

`SIMULATION_REVERTED` gives WARN. You would pay the fee and get nothing.

### A check could not run

`CHECK_UNAVAILABLE` gives BLOCK. It isn’t proof of anything bad. We just won’t say yes to something we couldn’t look at. Try again in a minute.

## Messages you paste for the AI

These rules run before the AI, and count with or without it.

| Rule                     | Looks for                                       |
| ------------------------ | ----------------------------------------------- |
| `SECRET_DETECTED`        | A recovery phrase or private key in the message |
| `ASKS_FOR_SECRET`        | Someone asking for one                          |
| `WALLET_VALIDATION_SCAM` | “Validate” or “sync” your wallet                |
| `FAKE_SUPPORT`           | Someone who claims to be support or an admin    |
| `AIRDROP_CLAIM_LINK`     | A push to claim a reward through a link         |
| `DOUBLING_SCHEME`        | Send crypto and get more back                   |
| `URGENCY`                | Pressure to act at once                         |
