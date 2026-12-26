# Noderune

Safety tools for people who use Robinhood Chain: check a request before you
sign it, see how much your wallet gives away about you, get paid at a fresh address every time, and rent a machine
by the minute. The site is at [noderune.com](https://noderune.com).

| Tool        | What it does                                                                                             |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| Check       | Simulates a transaction or reads a signature request, and says what it would take from you               |
| Token check | Buys and sells a token in a simulation, and shows who can still change its rules                         |
| Permissions | Lists who may still take tokens out of a wallet, and takes the permission back                           |
| Extension   | Runs the same check in the browser, before the wallet opens                                              |
| Explain     | Puts the result in plain words, with a model that runs in a verified enclave. It never decides a verdict |
| Threat list | Reports from users, checked against the chain, published as a Merkle root that contracts can verify      |
| Footprint   | Scores what a wallet's public history says about its owner                                               |
| Stealth     | ERC-5564 stealth addresses. The keys are made and kept in the browser                                    |
| Machines    | CPU and GPU machines, paid from a prepaid balance, billed for the minutes they ran                       |

## Token

The only real $NODR contract is `0x3ECDEF9c4F54064Dcad8eFE55c5F06ac6130fa4A` on Robinhood Chain. Any other address with this name
is a copy. [What its code can and can’t do](https://noderune.com/docs/token).

## Layout

```
apps/api            HTTP API (Hono)
workers             payments, payouts, rentals, threat list, stealth index
packages/core       money, ids, configuration helpers
packages/chain      addresses, RPC clients, price reading, EIP-3009
packages/db         Postgres access and migrations
packages/security   the rules behind Check
packages/ai         enclave attestation, secret filter, model client
packages/immunity   report verification and the Merkle tree
packages/privacy    stealth addresses and the footprint score
packages/compute    machine provider and pricing
packages/agent-wallet  the wallet tool agents pay with
extension           the browser extension (plain JavaScript)
contracts           PaymentReceiver, ThreatRegistry and AgentWallet (Solidity, Foundry)
web                 the site (Astro, React)
deploy              Docker Compose project and its guide
```

## Run it

You need Node 22 or later. No database, wallet or API key is needed for development: the development API keeps its
data in memory and fakes the chain, the model and the machines.

```sh
npm ci
npx tsx scripts/dev-api.ts        # API on 127.0.0.1:8810

cd web
npm ci
npm run dev                       # site on localhost:5173, passes /api to the API
```

## Check your changes

```sh
npm run lint
npm run format:check
npm run typecheck
npm test
npm run test:rules               # the rules behind Check, with coverage
cd web && npm run check && npm run build
```

For the contracts, install [Foundry](https://getfoundry.sh), then:

```sh
cd contracts
forge install foundry-rs/forge-std@v1.18.0 --no-git
forge test
```

## How money is handled

- Amounts are whole numbers everywhere: wei, millionths of a USDG, millionths of a dollar. Nothing is a float.
- The ledger only grows. The database refuses to change or delete a line, so a correction is a new line.
- A deposit counts once its block is `safe`, meaning its batch is on the parent chain.
- A transfer is stored before it is broadcast. After a crash the same transaction is sent again, never a second one.
- `PaymentReceiver` holds deposits and only its owner can move them. The payout wallet is separate and holds little.

## Deploy

See [deploy/README.md](deploy/README.md).

## Security

Please report a problem privately through the **Security** tab of this repository, not in a public issue. Never send
us a private key or a seed phrase. We will never ask for one.

## Licence

Copyright (c) 2026 Noderune. All rights reserved. The code is public so that you can read and check it, not to be
reused. See [LICENSE](LICENSE), and [NOTICE.md](NOTICE.md) for material from third parties.
