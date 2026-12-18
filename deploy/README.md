# Deploying the Noderune backend

One Docker Compose project (`noderune`) with its own Postgres, networks and volume.
It shares nothing with other projects on the host. Only the site and the API publish a port, both on loopback.

| Service  | What it does                                                        | Network                      |
| -------- | ------------------------------------------------------------------- | ---------------------------- |
| db       | Postgres 17, data in the `noderune_pgdata` volume                   | internal only                |
| migrate  | Applies `packages/db/migrations/*.sql`, then exits                  | internal only                |
| api      | HTTP API on container port 8810                                     | internal + egress            |
| watcher  | Reads payments from the chain and credits accounts                  | internal + egress            |
| settler  | Submits gasless USDG top-ups (EIP-3009), pays gas from a hot key    | internal + egress            |
| payout   | Pays withdrawals in USDG from a small hot wallet (profile `payout`) | internal + egress            |
| immunity | Verifies threat reports, builds and publishes the threat root       | internal + egress            |
| privacy  | Indexes public ERC-5564 stealth announcements                       | internal + egress            |
| compute  | Starts, watches, stops and bills rented GPU machines (Runpod)       | internal + egress            |
| web      | Serves the built site and passes `/api/*` to the API                | own network, shared with api |

## Before the first deploy

1. Deploy `PaymentReceiver` (see `contracts/script/DeployPaymentReceiver.s.sol`) with the
   treasury Safe as owner. Note the address and the deploy block.
2. Create a fresh settler key and fund it with a small amount of ETH on Robinhood Chain.
3. Create a fresh payout wallet (`payout.env`), send it a USDG float and a little ETH. Top-ups and
   withdrawals open together with `PAYMENTS=on`; until then the API shows no address to pay to.
   The treasury must hold enough USDG for what accounts could withdraw
   (`GET /api/v1/admin/withdrawals` shows it). ETH that comes in is owed in dollars, so convert it.
4. Optional: deploy `ThreatRegistry` (treasury Safe as owner) and create a separate publisher
   key for it. Without it, the immunity worker still verifies reports and builds roots,
   but publishes nothing on chain.

## First deploy

Run these on the server, in order:

```sh
# 1. Code goes to /opt/noderune (git clone or rsync; never copy .env files from a laptop).
cd /opt/noderune/deploy

# 2. Configuration. Every env file must be readable only by root.
cp env.production.example .env && chmod 600 .env
cp settler.env.example settler.env && chmod 600 settler.env
#    cp payout.env.example payout.env && chmod 600 payout.env         (payout, COMPOSE_PROFILES=payout)
#    Optional, each read only by the services that need it:
#    cp immunity.env.example immunity.env && chmod 600 immunity.env   (immunity)
#    cp ai.env.example ai.env && chmod 600 ai.env                     (api, immunity)
#    cp compute.env.example compute.env && chmod 600 compute.env      (compute)
#    Fill in .env: POSTGRES_PASSWORD (openssl rand -hex 24), PAYMENT_RECEIVER_ADDRESS,
#    WATCHER_START_BLOCK, APP_ORIGIN, API_PUBLISH_ADDR.
#    Fill in settler.env: SETTLER_PRIVATE_KEY.
#    IMMUNITY_PROTECTED_ADDRESSES in .env must include the settler address.

# 3. Build and start.
docker compose up -d --build

# 4. Check.
docker compose ps
docker compose logs --tail=50 migrate api watcher settler
curl -s http://$API_PUBLISH_ADDR:8810/api/health     # {"ok":true}
```

## Reverse proxy

The API must sit behind the existing reverse proxy, which terminates TLS and sets
`X-Forwarded-For` (`TRUST_PROXY=true`). Add one site block that proxies everything to the `web`
service, which passes `/api/*` on. `APP_ORIGIN` must be the exact public address. Validate the config before reloading the proxy, and
reload rather than restart it, so a bad config never takes the other sites down.

## Updates

```sh
cd /opt/noderune && git pull
cd deploy && docker compose up -d --build   # migrate runs again; applied files are skipped
```

The site is built before it is sent (`npm run build` in `web`). Copy the result to `web/dist.new` on the
server, then swap it in: `cd /opt/noderune/web && rm -rf dist.old && mv dist dist.old; mv dist.new dist`.
The `web` service needs no restart for that.

## Operations

- Logs: `docker compose logs -f watcher` (JSON lines, rotated at 3 x 10 MB per container).
- Backups: the `backup` service writes a checked dump to `/opt/noderune/backup/auto` every six hours. They sit on
  the same disk, so copy them elsewhere too, and clear old ones by hand.
- The ledger is append-only: a database trigger rejects UPDATE, DELETE and TRUNCATE on it.
  Fix a mistake with an `adjustment` entry, never by editing rows.
- If no RPC answers with the right chain id at start, the watcher exits and Docker restarts it.
  `rpc.degraded` in the logs means some configured RPCs were left out until the next restart.
- Credits wait for the `safe` block (about 9 minutes behind the head on mainnet). The API's
  `/api/v1/deposits` shows payments seen on chain but not yet credited as `confirming`.
- Security AI is optional. Without `ai.env` the AI routes return the rule-engine result with
  `ai: null`, and every threat report goes to human review. Look for `ai.ready` /
  `ai.disabled` and `judge.ready` / `judge.disabled` at start. The AI never sets a verdict.
- `IMMUNITY_AUTO_LIST` stays `false` until reports carry a bond: a reporter could stage a
  fake drain of their own wallet. Admins decide via `POST /api/v1/admin/reports/:id/decision`.
- The privacy worker indexes the whole Announcer history from block 0 by default
  (`STEALTH_START_BLOCK`, `STEALTH_WINDOW_BLOCKS`). Announcements that a scheme-1 wallet cannot
  use are skipped and counted as `skipped` in `announcements.indexed`.
- Footprints are queued jobs (one at a time, max 10 queued) whose wide log reads are paced at
  one per 2 s, because the RPC rate-limits them per IP and the watcher shares it. A job takes
  about 2 minutes and its result is kept in memory for 15 minutes. Wallet
  addresses sent to it are not stored or logged. Admins add exchange labels with
  `POST /api/v1/admin/labels`.
- Wallet tracking (opt-in, signed-in wallet only): the privacy worker reads all USDG/WETH
  transfers per safe batch but stores only rows of tracked wallets (the chain moves ~2.4M of
  these a day). Each new wallet gets one history backfill paced at one read per 5 s; a wallet
  stops being stored at 20,000 transfers (`capped`). Untracking deletes its rows. Tracked
  wallets get an instant footprint from the database.
- The privacy worker waits 60 s after start so the payments watcher catches up first.
- GPU rental (`COMPUTE_*` in .env, `RUNPOD_API_KEY` in compute.env):
  - Off by default. `COMPUTE_ACCESS=admins` limits renting to ADMIN_ADDRESSES; keep it on staging.
  - Staging and production must use different `COMPUTE_POD_PREFIX` values on one Runpod account:
    the orphan sweep terminates every machine with its own prefix that no open rental owns.
  - Each rental holds the full price of its length from the renter's credit. Billing starts when
    the machine is RUNNING and ends at the stop press, the deadline, or when the machine is found gone,
    in whole started minutes. Boot time (up to 15 min) is not billed to the renter.
  - Runpod also stops each machine on its own at length + 20 min, in case the worker is down.
  - Runpod puts an API key inside every pod that can lock the pod against deletion. Noderune
    overrides it at launch, unlocks before deleting, and ends rentals whose machine was locked or
    changed (stop reason `tampered`). `compute.tampered` in the compute logs means a renter tried.
  - `COMPUTE_CAPITAL_USD` caps the provider spend committed at once; the worker also refuses to
    launch when the Runpod balance minus `COMPUTE_BALANCE_BUFFER_USD` cannot cover open rentals.
  - To switch off: set `COMPUTE_PROVIDER=off` and keep compute.env. The worker then launches nothing
    and still stops and bills the open rentals.
- Stop everything: `docker compose down` (keeps the database volume). Never add `-v` unless
  you mean to delete the database.
