---
layout: ../../layouts/Docs.astro
title: "Footprint"
description: "A score from 0 to 100 for how easily your wallet can be tied to you, with the evidence and a fix for every point."
---

## Run it

Open [Footprint](/privacy#footprint), sign in, enter a wallet and, if you like, up to ten other wallets you own and keep apart. Footprint then also looks for links between them.

The first report takes two or three minutes, because your whole history is read. The addresses you typed are dropped as soon as it’s done.

If you want later reports at once, turn on **Keep it ready**. Noderune then stores the public token transfers of the wallet you signed in with, and nothing else. Turning it off deletes them. It can’t be turned on for someone else’s wallet.

It reads public data only. A higher score means you are more exposed. It says nothing about whether you did anything wrong.

## What adds to the score

| Signal                                        | Up to | What it means                          |
| --------------------------------------------- | ----- | -------------------------------------- |
| Transfers between your own wallets            | 35    | Anyone can see they belong together    |
| First funded by a service that knows you      | 30    | Your name is one request away          |
| Money moved to or from such a service         | 15    | Each transfer is another record of you |
| The exact amount goes in and out within a day | 10    | Sender and receiver can be matched     |
| Most activity in the same eight hours         | 10    | Hints at your time zone                |
| One address for everything                    | 10    | All you do is linked                   |
| A first funder anyone can follow              | 5     | The first thing a tracker looks at     |

Below 25 is low, from 25 is medium and from 55 is high. The total stops at 100.

## Read it again after a fix

The next report about the same wallets shows how many points it is up or down, what is gone and what is new. For this your browser keeps the score, the points per signal and a code made from the addresses, for the last ten reports. The addresses themselves are not written down, but someone who uses your browser and knows an address could test it against the code. **Forget my scores** deletes all of them.

## What it can’t see

It reads USDG and WETH transfers. **Plain ETH transfers are not included**, because they don’t appear in the records it uses. Services can only be recognised if we have a label for them, and that collection is still small. So a low score means “little found”, not “invisible”.

If your history is too long to read completely, the report tells you so.
