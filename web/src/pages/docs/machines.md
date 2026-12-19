---
layout: ../../layouts/Docs.astro
title: "Rent a machine"
description: "From an empty balance to a running job, in six steps."
---

> Anyone with a balance can rent. The [rates](/machines) are live, and the page shows what is free right now.

## Pick one

**Agent boxes** are small Linux computers without a graphics card. Choose one for coding agents, bots, scrapers and anything that mostly waits for an API.

**GPUs** are for running or training models. As a rule of thumb, 24 GB of memory fits small and medium models, 48 GB gives you room, and 80 GB is for large ones.

## Your first rental

1. [Sign in and add funds](/docs/pay).
2. Make an SSH key if you don’t have one: `ssh-keygen -t ed25519`
3. Copy the **public** half: `cat ~/.ssh/id_ed25519.pub`
4. Choose a machine, a system image and a length: 10 minutes to 2 hours to start with.
5. Paste the public key and start. The full price of that length is set aside.
6. When the status turns to running, copy the SSH command and log in.

## Keep a job running

If you disconnect, anything you started directly stops with you. Start it inside `tmux`:

```bash
tmux new -s agent      # open a session that stays
./run.sh               # start your job
# press Ctrl+B, then D, and close the laptop
tmux attach -t agent   # come back later
```

If `tmux` is missing, install it with `apt update && apt install -y tmux`.

## What you pay

You pay for started minutes, from the moment the machine is running until it stops. A machine that ran for 12 minutes and 5 seconds costs 13 minutes. Whatever you set aside and didn’t use goes back to your balance.

If you [hold enough $NODR](/docs/token), up to 10% comes off. The discount is fixed when you start the machine.

## Before it ends

**The disk is deleted when the machine stops**, whether you stop it or the time runs out. Push to a repository or copy files home while it is still running. Run this on your own computer, with the port and address from your SSH command:

```bash
scp -P 40022 root@203.0.113.7:/root/results.zip .
```

You can extend a running machine if you need longer, up to 24 hours in total. You can have one machine at a time.

## What isn’t allowed

No crypto mining, no scanning or attacking other computers, no spam, no scam sites and nothing illegal. We stop a machine that is used for it.

## If it doesn’t start

Sometimes the machine you picked is taken a moment before you. Then nothing is charged and the money goes back to your balance. Pick another one, or try again later. We also cap how much can be rented from us at once, so a large GPU may be refused while others are running.

## Keep it clean

Don’t put a recovery phrase or the key of a wallet with real money on a rented machine. If your agent needs to pay for things, give it a separate wallet with a small balance.
