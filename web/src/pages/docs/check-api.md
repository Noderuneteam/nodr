---
layout: ../../layouts/Docs.astro
title: "Let an agent check first"
description: "Check transactions, signatures, addresses and links from your own code, or let Claude Code and Codex do it before they pay."
---

A program can ask for the same checks as the [Check page](/check), with an API key. Checks are free and don’t count toward the key’s daily limit. We store nothing about them, and a token your program checks never shows up in the public list.

## Get a key

[Sign in](/docs/pay), open [Keys](/app#keys) and make one. Any key works, also one that may not rent machines. You need no balance for it.

## Let an agent do it

```bash
claude mcp add --transport http noderune-check https://noderune.com/api/check/mcp \
  --header "Authorization: Bearer ndr_…"
```

For Codex, put the key in the variable `NODERUNE_KEY` and add this to `~/.codex/config.toml`:

```toml
[mcp_servers.noderune-check]
url = "https://noderune.com/api/check/mcp"
bearer_token_env_var = "NODERUNE_KEY"
```

The agent gets six tools: `check_transaction`, `check_typed_data`, `check_address`, `check_link`, `check_token` and `list_permissions`.

## Or call it yourself

```bash
BASE=https://noderune.com/api/check/v1
AUTH="Authorization: Bearer ndr_…"
JSON="content-type: application/json"

curl -s -H "$AUTH" -H "$JSON" $BASE/tx \
  -d '{"from":"0x…","to":"0x…","value":"0","data":"0x…"}'
curl -s -H "$AUTH" -H "$JSON" $BASE/typed-data \
  -d '{"signer":"0x…","typedData":{"domain":{},"types":{},"primaryType":"","message":{}}}'
curl -s -H "$AUTH" -H "$JSON" $BASE/address -d '{"address":"0x…"}'
curl -s -H "$AUTH" -H "$JSON" $BASE/domain -d '{"url":"https://…"}'
curl -s -H "$AUTH" -H "$JSON" $BASE/token -d '{"address":"0x…"}'
curl -s -H "$AUTH" -H "$JSON" $BASE/permissions -d '{"address":"0x…"}'
```

`/token` does the same as the [Token check](/token-check): it simulates a purchase and a sale and answers with a verdict. `/permissions` lists who may still take tokens out of a wallet. Each entry has `takeBack`, the transaction that ends it. Let the owner of the wallet agree before you send one. An account can ask these two 12 times a minute together.

Transactions and signatures are checked for Robinhood Chain. If a transaction carries EIP-7702 authorizations, send them as `authorizationList`. A field we don’t know is refused, so nothing goes unchecked without you noticing. With `counterparties`, a list of up to 100 addresses you already deal with, look-alikes of those are found too. All fields are in [openapi.json](/openapi.json).

## Read the answer

| `verdict` | What your program should do                        |
| --------- | -------------------------------------------------- |
| `BLOCK`   | Stop. Don’t sign and don’t pay                     |
| `WARN`    | Show the reasons in `findings` to a person and ask |
| `ALLOW`   | Go on. No rule found a problem                     |

**ALLOW is not a promise.** A new scam that nobody has reported can pass. Every rule is [public](/docs/rules).

If the answer is an error, or none at all, treat it as `BLOCK`.

| `error`                | What happened                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| `missing_key`          | The key is wrong or switched off                                                           |
| `invalid_request`      | Something is missing, has the wrong form, or is a field we don’t check. `fields` says what |
| `invalid_typed_data`   | The signature request can’t be read                                                        |
| `invalid_domain`       | That is not a link or a site name                                                          |
| `rate_limited`         | More than 60 checks in a minute, counted for your whole account                            |
| `security_unavailable` | Checks are closed right now                                                                |
