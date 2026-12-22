---
layout: ../../layouts/Docs.astro
title: "Let an agent pay"
description: "Set up an agent wallet: limits you choose, a check before every payment, and a way for Claude Code or Codex to use it."
---

An agent wallet is a contract on Robinhood Chain that belongs to you. A program, such as a coding agent, can make payments from it. It can’t go past your limits, and only you can take the rest of the money out.

## Set it up

1. On the machine where the agent runs, get its address. The tool makes a key there the first time, and the key stays on that machine:

   ```bash
   curl -fsSLO https://noderune.com/machine/wallet-2.mjs
   node wallet-2.mjs address
   ```

   On a [machine from us](/machines) that comes with the tool, just type `wallet address`.

2. Open [Agents](/agents#agent-wallet), sign in and make the wallet. Your own wallet asks you to confirm one transaction.
3. Put in the agent’s address, how long it may pay, and the most it may spend per payment and per day. Send it a little ETH for network fees in the same step.
4. Put money in. USDG and ETH both work.
5. Back on the machine, run the line the page shows you:

   ```bash
   node wallet-2.mjs use 0x…
   ```

## Pay

```bash
node wallet-2.mjs status
node wallet-2.mjs pay 2.50 USDG 0x…
node wallet-2.mjs pay 0.001 ETH 0x… --site https://shop.example
```

With `--site`, the website that asked for the payment is checked too. For another token, use its address instead of `USDG`. You set limits for other tokens on the contract itself, with `setLimit`; our page only covers USDG and ETH.

A refused payment costs nothing, and the tool says why.

## Top up your balance

Machines and AI answers are paid from your Noderune balance. Your agent can fill it from the wallet, so a job doesn’t wait for you:

```bash
node wallet-2.mjs topup 5 USDG
```

- The money goes to the balance of the wallet that owns the agent wallet. Sign in with that one to see it.
- It counts toward the limits per payment and per day like any other payment.
- It arrives once the chain says the payment is final, usually within 15 minutes.
- What you don’t spend, you can [take back](/docs/pay#take-your-money-back). The agent can’t.

If you only allow listed addresses, add `0x19f300DC56414F80A57d1a3822d382a27536d46e` to your list first. Do you still have `wallet-1.mjs`? It keeps working, but can’t top up. Download the new file and use it in the same way: the agent’s key and wallet stay.

## Let the agent do it

The tool speaks the Model Context Protocol, so an agent can look at the balance, pay and top up by itself. Add it once:

```bash
claude mcp add wallet -- node /full/path/to/wallet-2.mjs mcp
codex mcp add wallet -- node /full/path/to/wallet-2.mjs mcp
```

The agent then has three tools, `wallet_status`, `wallet_pay` and `wallet_topup`. Claude Code and Codex ask you before they use a tool unless you turn that off. Leave it on until you trust what you built.

## What is checked

Before each payment the tool asks `noderune.com`. We simulate the transfer from your wallet on the current chain and look at the result with [the same rules](/docs/rules) as our other checks. Nobody is there to answer “are you sure?”, so a warning is enough to refuse. Payments are refused when:

- the address or the website is on a threat list
- the address looks like one the agent paid before, or like yours, but isn’t
- the payment would fail
- the check itself can’t run

If all is well, we sign that one payment. The signature is good for two minutes, works once, and only for your agent.

## What can go wrong

**Someone takes over the agent or its machine.** They can pay themselves, up to your limits, until you stop the agent or the money runs out. A new address that nobody has reported passes the check. Over midnight UTC a new day starts, so two days’ worth can go within minutes. Press **Stop the agent** and take the money out.

**A web page or a message talks the agent into paying.** The same limits apply. Keep them small and don’t let an agent that reads strangers’ text pay without asking you.

**Someone steals our signing key.** With it alone they can do nothing. Together with your agent’s key they could skip the check, but not your limits.

**Noderune is down or gone.** The agent can’t pay. You can still take everything out: call `withdraw` on your wallet contract from your own wallet. You can also put in a guard of your own with `setGuard`.

**The contract has a mistake.** It is short, it can’t be changed after it’s made, and its [code and tests](https://github.com/Noderuneteam/nodr/blob/main/contracts/src/AgentWallet.sol) are public. The [contract that makes the wallets](https://repo.sourcify.dev/4663/0x812c173EE5CBCfB990463ce176c0b9a7AFBFCA3D) is at `0x812c173EE5CBCfB990463ce176c0b9a7AFBFCA3D`, and its code there matches. Nobody outside has audited it yet, so put in only what you could stand to lose.

## A machine for a week

When we have some on offer, [Agents](/agents) shows a machine with Claude Code, Codex and this tool installed. It costs one price for 7 days, taken from your balance.

- Stop it within 24 hours and it costs nothing. After that the full price counts, even if you stop early.
- If it is lost or ends because of us after the first day, you pay only for the part of the week that ran.
- Your files stay until it ends. Then the disk is wiped, so push your work somewhere else. A machine can also fail before its week is over.
- The agent’s key is on that disk too. ETH you sent the agent for fees goes with it. What is in the agent wallet stays yours.
- There is one for each wallet, and it can’t be extended.

## What we see

We see the payments the tool asks about: your wallet contract, the address, the amount, and the website if you name one. We don’t store them. Payments themselves are public on the chain, like any other.
