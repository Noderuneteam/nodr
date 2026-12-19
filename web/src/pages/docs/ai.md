---
layout: ../../layouts/Docs.astro
title: "Ask the private AI"
description: "A second opinion on messages and verdicts, from a model running in a sealed machine that Noderune verifies first."
---

[Ask it here](/ai). You sign in with your wallet first, which is free.

## Good things to ask

- Paste a DM, an email or a post and ask whether it looks like a scam.
- Open a verdict you don’t follow and get it explained in everyday words.
- Choose English or Indonesian for the answer.

To get a verdict explained, run a [check](/check) and press **Explain it in plain words** under the result.

Links and addresses inside a message are looked up too, up to five of each.

## How much you can ask

30 answers a day, or 150 if you [hold $NODR](/docs/token), starting over at midnight UTC. When they’re used up, the fixed rules keep working: links and addresses in a message are still checked, and verdicts never needed the AI.

## What it is never shown

**Recovery phrases and private keys.** If your text contains one, our page stops it in your browser and nothing is sent. The server looks for them a second time, so a message that reaches it another way never gets to the AI either.

**Personal details we recognise.** Email addresses, payment card numbers and transaction hashes are swapped for labels such as `[EMAIL_1]` before the message reaches the AI, and put back in your answer. Phone and ID numbers are recognised in Indonesian formats for now. Names and street addresses are not recognised, so leave them out.

## What “sealed machine” means

The model runs in hardware that keeps its memory encrypted, designed so that even the company operating the server can’t read it. The processor signs a report saying which software is running. Noderune checks that report before it sends anything, and checks a signed receipt with every answer.

If a check fails, there is no AI answer. You still get the verdict.

## What it can’t do

It can’t change a verdict. It can be wrong, and it can miss a scam that is worded well. It doesn’t know you, so it can’t tell whether the “friend” in your message is really your friend. Call them.
