---
layout: ../../layouts/Docs.astro
title: "Check a request"
description: "What you can paste, how to copy it from your wallet, and how to read what comes back."
---

## What you can paste

| Paste               | For example                             | What you learn                                                                                                       |
| ------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| A link              | `https://claim.example/win`             | Whether the site is on our threat list or MetaMask’s public phishing list, or uses letters that imitate another name |
| An address          | `0x1f98…c2a1`                           | Whether it is a person’s wallet or a contract, and whether it is listed                                              |
| A transaction       | JSON with `from`, `to`, `value`, `data` | What it would move, and what comes back                                                                              |
| A signature request | JSON typed data                         | What the signature allows, for whom and until when                                                                   |

Noderune works out which one it is. If it can’t, it tells you instead of guessing.

## Copy a transaction from your wallet

1. When the wallet window opens, don’t press anything yet.
2. Look for a tab or a section called **Data**, **Hex** or **Raw**.
3. Copy the recipient and the data.
4. Put them together like this, with your own public address in `from`:

```json
{
  "from": "0xYourWallet",
  "to": "0xTheContract",
  "value": "0",
  "data": "0x095ea7b3…"
}
```

`value` is the ETH you would send, counted in wei. Leave it out if it is zero.

## Copy a signature request

Signature windows usually show the message as a list of fields. If yours offers **Copy** or a raw view, paste the whole thing. It should contain `domain`, `types`, `primaryType` and `message`. Noderune then asks for your public address, because what a permission can take depends on who signs it.

Can’t copy it? Check the **link** and the **spender address** instead.

## Read the answer

The coloured parts of the data are the parts that matter: who gets the power, and how much. Pale zeros are padding. Under them you’ll find the same thing in words, then the reasons for the verdict.

For a transaction you also see the block it was simulated at. The chain moves on, so check again if you come back an hour later.

## Send it to a friend

**Copy the result** gives you the verdict and the reasons as plain text, ready for a chat. The wallet that would sign is not in it. The address of a site is written with `[.]`, so nobody opens it by accident.

## What happens to what you paste

Checks run on our server, because the simulation has to. They aren’t tied to an account. Recovery phrases and private keys are caught in your browser and never sent. See [What we keep](/docs/data).
