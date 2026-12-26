---
layout: ../../layouts/Docs.astro
title: "What we keep"
description: "The short list of what Noderune stores, and what it doesn’t."
---

## Without an account

| You do this                            | What we store                                                                                                                                                                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check a token address                  | Which token, the name it gives itself, how often it was checked and the hour of the last check, until 30 days after that. This list is public. Nothing about who asked                                                                                            |
| Check anything else                    | Nothing in our database. With every check, the server sees your request while it answers. It uses your network address to limit abuse and to count a visitor once an hour                                                                                         |
| Use the browser extension              | Nothing in our database. The transaction or signature and the name of the site are checked like anything else. Plain messages never leave your browser                                                                                                            |
| See who can take your tokens           | Nothing. The address is used for one answer. From the chain we keep which contracts may take which tokens, never whose wallet allowed it                                                                                                                          |
| Look back at your checks               | Your last 20 checks, in your own browser, until you press **Forget them all**                                                                                                                                                                                     |
| Compare footprint scores               | The last ten scores, in your own browser, until you press **Forget my scores**                                                                                                                                                                                    |
| Copy a result or turn on notifications | Nothing on our side. Both happen in your browser                                                                                                                                                                                                                  |
| Paste a recovery phrase by mistake     | Nothing. Your browser stops it before it is sent                                                                                                                                                                                                                  |
| Switch between night and dawn          | Your choice, in your own browser                                                                                                                                                                                                                                  |
| Connect a wallet                       | Nothing on our side until you sign in. Your browser remembers the address. A wallet installed in this browser connects directly. One on your phone connects through WalletConnect, which sees your network address, your public address and which wallet you pick |
| Open a page that reads the chain       | Nothing on our side. Your browser asks Robinhood Chain’s own server, or PublicNode if that one can’t be reached. Whoever answers sees your network address and the wallet it is about                                                                             |

## With an account

| You do this                            | What we store                                                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in                                | Your public address, the session and the name of your browser. We keep a hash of the session token, not the token                             |
| Add funds or rent                      | Payments, balance changes, rentals and kept disks, including your public SSH key                                                              |
| Report a scam                          | The report, your note and your address                                                                                                        |
| Stay signed in                         | How much $NODR your wallet holds, read about once an hour and deleted after 8 days                                                            |
| Ask the AI                             | We don’t store your question                                                                                                                  |
| Use the AI API                         | A fingerprint of each key, and for 30 days: which model answered, when, its tokens and its price. Never the question or the answer            |
| Check with a key                       | A fingerprint of the key and when it was last used. Never what was checked                                                                    |
| Use the task board                     | Nothing. The list, your code and the results stay on the machine you rent and are deleted with it. Its AI requests count as use of the AI API |
| Run Footprint                          | Neither the wallets you enter nor the report is saved. The report stays in memory for a short while so you can read it                        |
| Turn on **Keep it ready** in Footprint | The USDG and WETH transfers of your own wallet, until you switch it off                                                                       |
| Use stealth addresses                  | Public records from the chain. Your keys stay in your browser                                                                                 |

## What we can’t promise

To read the chain, our server asks other computers. Those see which address or transaction is being looked up, though not who asked. And what you do on Robinhood Chain is public, whatever we store.
