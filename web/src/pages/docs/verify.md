---
layout: ../../layouts/Docs.astro
title: "Check our proofs"
description: "Two claims on this site can be tested without taking our word for it. Here is how."
---

## The threat list

**Claim:** you can tell if an entry was added, changed or removed.

1. Get the current fingerprint: [/api/v1/threats/root](/api/v1/threats/root). Note the `id` and the `root`.
2. Download the list behind it: `/api/v1/threats/dataset/<id>`.
3. Rebuild the fingerprint and compare. Keep a copy, so you can compare later versions too.

Each entry is hashed twice with keccak-256 after ABI encoding, in the layout of OpenZeppelin’s `StandardMerkleTree`:

```text
address   keccak256(keccak256(abi.encode(uint8(0), address)))
site      keccak256(keccak256(abi.encode(uint8(1), keccak256(name))))
```

Sort the entries by hash and drop duplicates. Hash them in pairs, the smaller one first, until one is left. If a row has an odd number, the last one moves up unchanged. An empty list has an all-zero fingerprint.

The contract `0xde7c0586bcb5071b217ca1914c04b6f67715cd5c` on Robinhood Chain holds the current fingerprint. Compare yours with `root()`, or let the contract check an entry with `isDomainListed` or `isAddressListed` and the proof from `/api/v1/threats/proof`. Each new version is also recorded as a `RootPublished` event, with the number of entries. Version numbers only go up by one, and nobody can change or remove an event, including us. [The contract’s source is verified](https://repo.sourcify.dev/4663/0xde7c0586bcb5071b217ca1914c04b6f67715cd5c).

## The AI’s machine

**Claim:** the software that answers is a version we have inspected.

Open [/api/v1/ai/attestation](/api/v1/ai/attestation). You’ll find:

| Field           | What it is                                           |
| --------------- | ---------------------------------------------------- |
| `release`       | The release we matched                               |
| `composeHash`   | Fingerprint of the software that is running          |
| `mrtd`          | What the processor measured when the machine started |
| `tlsSpkiSha256` | The connection keys that belong to that machine      |
| `verifiedAt`    | When we last checked it                              |

If `attestation` is `null`, our latest check failed and the AI is switched off.

That page is still our word. For the strongest test, request the raw report from the operator of the gateway, Phala, and verify Intel’s signature with an independent tool. Then compare the fingerprint in it with the one above. That leaves us out completely.
