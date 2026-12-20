---
layout: ../../layouts/Docs.astro
title: "Use the AI in your own tools"
description: "One key and one address for any program that speaks OpenAI’s chat format. Answers come from verified enclaves and are paid from your balance."
---

## Set it up

1. [Sign in and add funds](/docs/pay).
2. [Make a key](/ai#keys). Give it a name and the most it may spend in a day.
3. Give your tool these three things:

| Setting  | Value                                                   |
| -------- | ------------------------------------------------------- |
| Base URL | `https://noderune.com/api/ai/v1`                        |
| API key  | Your key, which starts with `ndr_`                      |
| Model    | One from [the list](/ai#prices), such as `z-ai/glm-5.3` |

Try it from a terminal:

```bash
curl https://noderune.com/api/ai/v1/chat/completions \
  -H "Authorization: Bearer $NODERUNE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "qwen/qwen4-35b-a3b", "messages": [{"role": "user", "content": "Hello"}]}'
```

Or from Python, with OpenAI’s own library:

```python
from openai import OpenAI

client = OpenAI(base_url="https://noderune.com/api/ai/v1", api_key=key)
answer = client.chat.completions.create(
    model="z-ai/glm-5.3",
    messages=[{"role": "user", "content": "Hello"}],
)
```

## OpenCode

Put this in `opencode.json` in your project, and the key in the variable `NODERUNE_KEY`:

```json
{
  "provider": {
    "noderune": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Noderune",
      "options": {
        "baseURL": "https://noderune.com/api/ai/v1",
        "apiKey": "{env:NODERUNE_KEY}"
      },
      "models": {
        "z-ai/glm-5.3": { "name": "GLM 5.3", "limit": { "context": 1048576, "output": 16384 } },
        "deepseek/deepseek-v4.1-flash-1214": {
          "name": "DeepSeek V4.1 Flash",
          "limit": { "context": 1048576, "output": 16384 }
        }
      }
    }
  }
}
```

Then start it with `opencode --model noderune/z-ai/glm-5.3`. It also works on a [machine you rent here](/docs/machines).

Codex and Claude Code speak other formats, so they don’t work with this address.

## What you pay

You pay for the tokens of each answer at [the listed price](/ai#prices). Input the model has read before costs less, where the model supports it. Every answer says what it cost in dollars, under `usage.cost`.

Before an answer starts, the most it could cost is set aside, and the rest comes back when it’s done. That amount depends on `max_tokens`. If you leave it out, we count with 16,384, so set it lower if your balance is small.

No answer, no charge. If you hang up while the model is working, it finishes and you pay for that answer.

## Why an answer comes all at once

With every answer the enclave sends a signed receipt, and we check it before you get a word. So a streamed answer arrives in one piece at the end. The stream stays open in the meantime.

If the check fails you get an error, never an unchecked answer.

## Who can read it

Your question goes to our server over an encrypted connection, and from there over another one that ends inside the enclave. Our server holds it in memory for that moment. It isn’t stored and isn’t written to a log, and neither is the answer.

We do keep which model answered, when, how many tokens it took and what it cost, for 30 days. The charge itself stays in your account’s history.

Unlike the [message check](/docs/ai), nothing is taken out of your text here. Don’t send a recovery phrase or a private key.

## Limits

- 60 requests a minute for a key, and 5 answers at a time for an account.
- 1 MB for a request, 16,384 tokens and 5 minutes for an answer.
- Text and tools only. No pictures, and one answer for each request.
- 10 keys for an account. Switch one off and it stops working at once.

## When something goes wrong

| Status | Code                                  | Means                                                             |
| ------ | ------------------------------------- | ----------------------------------------------------------------- |
| 400    | `invalid_request`, `refused_by_model` | The request has the wrong form, or the model didn’t accept it     |
| 401    | `invalid_api_key`                     | The key is wrong or was switched off                              |
| 402    | `insufficient_balance`                | Your balance doesn’t cover the most this answer could cost        |
| 404    | `model_not_found`                     | We don’t have that model                                          |
| 429    | `rate_limited`, `too_many_at_once`    | Slow down, then try again                                         |
| 429    | `daily_limit`                         | The key’s limit doesn’t leave room for this answer today          |
| 502    | `not_verified`, `no_answer`           | The check failed, or the model gave nothing usable. Not charged   |
| 503    | `unavailable`                         | The AI API is closed, or busy with more than we can pay for today |
| 504    | `timeout`                             | It took longer than 5 minutes. Not charged                        |

## If a key gets out

[Switch it off](/ai#keys) and make a new one. The most someone could have spent is the key’s limit for that day. A key can’t withdraw money or see your account. It can only [rent a machine](/docs/gpu-api) if you allowed that when you made it.
