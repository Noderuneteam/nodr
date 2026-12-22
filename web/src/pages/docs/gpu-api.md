---
layout: ../../layouts/Docs.astro
title: "Let an agent rent a GPU"
description: "Rent, use and stop machines from your own code, or let Claude Code and Codex do it, within a daily limit you set."
---

A program can rent the same machines you can, with an API key instead of a sign-in. It pays from your balance, never more in a day than the limit of its key.

## Make a key that may rent

1. [Sign in and add funds](/docs/pay).
2. Open [Keys](/app#keys) in the app, give the key a name and a limit per day, and tick **It may also rent machines**.
3. If its machines need your files, also tick **It may also use my kept disks**. They can then read, change and delete what is on them.
4. Copy the key. We show it once.

The limit covers everything the key does in a day, answers of the AI and rentals together. While a machine runs, the price of its whole time counts. Afterwards only what was used does.

## Let an agent do it

We speak the Model Context Protocol, so there is nothing to install:

```bash
claude mcp add --transport http noderune-gpu https://noderune.com/api/gpu/mcp \
  --header "Authorization: Bearer ndr_…"
```

For Codex, put the key in the variable `NODERUNE_KEY` and add this to `~/.codex/config.toml`:

```toml
[mcp_servers.noderune-gpu]
url = "https://noderune.com/api/gpu/mcp"
bearer_token_env_var = "NODERUNE_KEY"
```

The agent gets six tools: `gpu_list`, `gpu_rent`, `gpu_status`, `gpu_extend`, `gpu_disks` and `gpu_stop`. Then ask for what you need, for example: “Run train.py on the cheapest GPU with 24 GB, bring the results here and stop the machine.”

## Or call it yourself

```bash
BASE=https://noderune.com/api/gpu/v1
AUTH="Authorization: Bearer ndr_…"

curl -s $BASE/machines                        # machines, rates and programs, no key needed
curl -s -H "$AUTH" $BASE/rentals \
  -H 'content-type: application/json' \
  -d '{"machine":"rtx-4090","program":"run-script","minutes":60,"stopWhenIdleMinutes":15}'
curl -s -H "$AUTH" $BASE/rentals/ID           # how it is doing
curl -s -H "$AUTH" $BASE/rentals/ID/extend \
  -H 'content-type: application/json' -d '{"minutes":30}'
curl -s -H "$AUTH" $BASE/disks                # the kept disks it may use
curl -s -H "$AUTH" -X POST $BASE/rentals/ID/stop
```

| Field                 | What it is                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `machine`             | An id from the list of machines                                                                                    |
| `program`             | An id from the list of programs                                                                                    |
| `minutes`             | How long at most. The price of this time is set aside                                                              |
| `sshPublicKey`        | To log in over SSH. Needed for programs that don’t open in the browser                                             |
| `stopWhenIdleMinutes` | Stops a GPU that did nothing for this long, from 10 minutes. Leave it out to keep it going                         |
| `disk`                | The id of a [kept disk](/docs/machines#keep-your-files). It opens at `/workspace` and stays when the machine stops |

A running rental answers with `ssh`, `url` or both. The `url` opens the program, and whoever has it can use the machine, so treat it like a password.

Every call and field is also described in [openapi.json](/openapi.json), for tools that build a client from it. An agent that only knows our address finds the short version in [llms.txt](/llms.txt).

## Run your own script

The program `run-script` takes a Python file and what it needs, and gives back what it wrote to the folder `results`. PyTorch is installed. This does it without SSH, once the rental has a `url`:

```bash
URL=…                       # the url of the rental
BASE=${URL%/open/*}

curl -sc jar -o /dev/null "$URL"                                 # open the door once
curl -sb jar $BASE/api/state                                     # answers with JSON when it is ready
curl -sb jar -T main.py "$BASE/api/files/main.py?at=0&last=1"
curl -sb jar -d '{"MAIN":"main.py"}' $BASE/api/start
curl -sb jar $BASE/api/jobs/0001/log                             # what it prints
curl -sb jar -o results.zip $BASE/api/jobs/0001/all.zip
```

In the first minute an answer can be a `404` with nothing in it. The provider is still connecting the machine, so send the same request again.

One upload can be up to 32 MB. For a larger file, send pieces one after another, with `at` set to the bytes already sent and `last=1` on the final one.

## What a key can’t do

A key sees, lengthens and stops the rentals it made itself. Time it adds counts for the day it adds it on. It uses [kept disks](/docs/machines#keep-your-files) only if you allowed that, and it can’t buy, rename or delete one. It can’t withdraw money, see your account or make other keys.

Whoever has the key can spend its limit every day until you [switch it off](/app#keys). A machine it rented keeps running then. Stop it on the [machines page](/app#machine).

An agent can also be talked into renting by a page it reads. Keep the limit close to what the job costs, and leave the question before each tool on in Claude Code and Codex.

The rental is paid from your Noderune balance. An agent with an [agent wallet](/docs/agent-wallet#top-up-your-balance) can top that balance up by itself, within the limits of the wallet.

## When it says no

| `error`                           | What happened                                                     |
| --------------------------------- | ----------------------------------------------------------------- |
| `missing_key`, `key_may_not_rent` | The key is wrong, switched off, or was made without renting       |
| `key_limit`                       | More than the key may still spend today. `availableUsd` says what |
| `insufficient_credit`             | Your balance doesn’t cover the whole time                         |
| `no_capacity`                     | That machine is sold out right now                                |
| `capacity_limit`                  | Too much is rented from us at once. Try less time, or later       |
| `open_job_exists`                 | Your account already has a machine. One at a time                 |
| `machine_too_small`               | The program needs a GPU with more memory                          |
| `key_may_not_use_disks`           | The key was made without the use of kept disks                    |
| `disk_in_use`                     | Another of your machines has that disk                            |
| `too_late`, `max_length`          | Less than a minute is left, or the rental would get too long      |
| `rate_limited`                    | More than 60 requests or 10 orders in a minute                    |
