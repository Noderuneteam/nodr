---
layout: ../../layouts/Docs.astro
title: "API"
description: "What you can read from your own code today, and the shape of a check."
---

## Open to everyone

These answer plain `GET` requests with JSON. Limits are per network address.

| Path                                           | Returns                                                                                        | Per minute |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------- |
| `/api/v1/threats/known`                        | How many phishing sites from MetaMask’s public list are blocked, and when we last refreshed it | 120        |
| `/api/v1/threats/root`                         | The latest fingerprint, and the latest one on chain                                            | 120        |
| `/api/v1/threats/dataset/<id>`                 | The full list behind a fingerprint                                                             | 30         |
| `/api/v1/threats/proof?kind=address&value=0x…` | Proof that an entry is listed, once the list is on chain                                       | 120        |
| `/api/v1/threats/reports`                      | Reports that led to an entry, with the fingerprint that sealed them. Never who reported        | 120        |
| `/api/v1/ai/attestation`                       | The papers of the AI’s machine                                                                 | 30         |
| `/api/v1/compute/offers`                       | Machines, system images and live rates                                                         | 60         |
| `/api/gpu/v1/machines`                         | The same list for programs. [Renting with a key](/docs/gpu-api)                                | 300        |

Calls that need a key, for renting machines, asking the AI and checks, are described in [openapi.json](/openapi.json). For agents there is [llms.txt](/llms.txt).

## Checks

Your own programs and agents check with a key, at `/api/check/v1`. [How to do that](/docs/check-api). The paths below are the ones this site uses itself, and from elsewhere they answer `403 forbidden_origin`. The shape is the same for both:

```http
POST /api/v1/check/tx
{ "from": "0x…", "to": "0x…", "value": "0", "data": "0x…" }

POST /api/v1/check/typed-data
{ "signer": "0x…", "typedData": { "domain": {}, "types": {}, "primaryType": "", "message": {} } }

POST /api/v1/check/address
{ "address": "0x…" }

POST /api/v1/check/domain
{ "url": "https://…" }
```

Every answer has a `verdict` and a list of `findings`:

```json
{
  "verdict": "WARN",
  "host": "xn--robinhod-0vb.com",
  "findings": [
    {
      "code": "LOOKALIKE_DOMAIN",
      "severity": "warn",
      "message": "xn--robinhod-0vb.com uses non-Latin characters that can imitate a familiar name. Check the address bar letter by letter.",
      "evidence": { "host": "xn--robinhod-0vb.com" }
    }
  ]
}
```

Build on `verdict` and `code`. The wording of `message` can change.

## When something goes wrong

| Status | Means                                  | Do this                         |
| ------ | -------------------------------------- | ------------------------------- |
| `400`  | The request is incomplete or malformed | Fix it. Trying again won’t help |
| `401`  | You need to sign in, or send a key     | Sign in again, or check the key |
| `403`  | Not allowed from where you are calling | See above                       |
| `429`  | Too many requests                      | Wait a minute                   |
| `503`  | That part is unavailable               | Treat it as BLOCK               |

**Never read an error as permission.** If you didn’t get a verdict, you don’t have an ALLOW.
