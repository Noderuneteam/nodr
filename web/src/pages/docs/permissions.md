---
layout: ../../layouts/Docs.astro
title: Take back permissions
description: See which addresses may still take tokens out of your wallet, and end the ones you no longer need.
---

When you swap or deposit, the app first asks for permission to take a token out of your wallet. That permission stays after you are done, often without a limit. If the app is attacked later, or was a scam from the start, it can still be used.

[Permissions](/permissions) shows the ones that are open right now, and ends them.

## See what is open

1. Open [Permissions](/permissions). Paste a wallet address, or connect your wallet to have it filled in.
2. Press **Check permissions**. It takes a few seconds, it is free, and you don’t sign in.
3. Read the list from the top. The dangerous ones come first.

| What you see                | What it means                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------- |
| On the threat list          | This address is a reported scam. Take the permission back now                       |
| Given to an ordinary wallet | Real apps use contracts. A person’s wallet has no honest reason to take your tokens |
| All your USDG               | There is no limit. It covers what you hold now and what you add later               |
| Up to 20 USDG               | It can take that much and no more                                                   |
| It isn’t the real one       | A fake token with a familiar name. Leave it alone                                   |

## Take one back

Press **Take it back** and confirm in your wallet. The transaction sets that one permission to 0. It moves no tokens, and you pay only the network fee. Afterwards we read the chain again, and the row changes only when the permission is really gone.

You need the wallet that gave the permission. For any other address you can look, but not change anything.

If you use the app again, it asks for a new permission. Give it the exact amount you need.

## What it doesn’t show

- **Tokens you don’t hold.** We check the ones in your wallet only.
- **Very rare tokens.** We look at the 10,000 tokens people give permissions for most. The page says how many were left out. USDG, WETH and $NODR are always checked.
- **Tokens that give no answer.** Some broken or hostile tokens can’t be read. The page counts them, because we know nothing about them.
- **Rare apps from long ago.** We read the history of the chain from the newest block back. The page names the date up to which it is complete. Before that date you see the common apps only.
- **NFTs.** Permissions for collections are not in the list yet.
- **Permissions inside Permit2.** Many apps share this contract, and it keeps a list of its own. If you end the permission you gave to Permit2 itself, none of those can take that token any more.

If the chain doesn’t answer, the page says so. It never shows an empty list as good news.

## What we keep

We read public permission events and keep which contracts were allowed to take which tokens, and how often. We don’t keep whose wallets gave them. The address you check is used for that one answer and is not stored.
