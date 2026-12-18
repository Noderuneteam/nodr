---
layout: ../../layouts/Docs.astro
title: "Stealth addresses"
description: "Get paid at a new address every time, without setting up a new wallet every time."
---

## The problem

When you give someone your address, you give them your balance, your history and everyone you have dealt with. That is true for a client, a landlord and the stranger who bought your bike.

## How it works

1. Your browser makes two pairs of keys: one to **find** payments and one to **spend** them.
2. You share one public code, called a stealth meta-address. It isn’t an address, so nobody can look up a balance.
3. The payer’s wallet mixes your code with a random number and gets a fresh address. Only your spending key can open it.
4. A small public note is published with the payment, so that your browser can recognise it.

## Get your code

1. Open [Privacy](/privacy) and press **Make my code**. You don’t need to sign in.
2. Choose a password. Your browser saves a small file with your keys, locked with that password.
3. Open that file once. Only then does your code appear, so that nobody can pay you before you know the backup works.
4. Share the code. To see what came in, open the file again and press **Find my payments**.

A payment shows up about 15 minutes after it was made. The amount comes from a public note that anyone can write, so look at the balance in your wallet before you hand anything over.

To spend it, copy that address’s private key into your wallet.

## Pay someone

Paste their code, choose an amount, and confirm twice in your wallet: first the public note, then the payment. The note goes first because without it they could never find the money.

If they have published their code, you can type their normal wallet address instead.

## Open standards

We use two open standards, ERC-5564 for the addresses and ERC-6538 for publishing your code. Any wallet that supports them can pay you, and you aren’t locked in to us.

## Keep your keys

The keys are made in your browser and we never receive them. That also means **we can’t restore them**. If you lose the key file or forget its password, the money at those addresses is gone.

Keep the file in two places, for example on your computer and on a USB stick, and the password in your password manager. The page forgets the keys when you close it.

## How people undo their own privacy

- **Sweeping everything into one wallet.** That links all the payments to each other, and to you.
- **Paying the fee from your main wallet.** Sending ETH to a stealth address so that it can move tokens draws a line straight back to you.
- **Moving the exact same amount right away.** Anyone can match 1,243.50 in with 1,243.50 out.

## What stays visible

The amount, the time and the payer’s address are public. The payer knows who they paid.
