# Sunshine Escrow

**Crowdfund a public-records request. The money moves only when the records do.**

Sunshine Escrow is a Soroban smart contract and a one-page web app on Stellar.
Anyone can open a bounty for a public-records request (FOIA, or a state
"sunshine law" request) with the legal response deadline. The public pledges
XLM into escrow. When the agency produces the records, the requester posts
the SHA-256 of what was produced and an arbiter confirms it, and the escrow pays
out. If the deadline passes with nothing delivered, anyone can mark the request
**Unanswered**. That writes a permanent, timestamped on-chain record that the
agency missed its deadline, and every backer gets a refund.

Built for **Stellar Hacks: Full Orbit**.

**Live app:** https://sunshine-escrow.vercel.app

> All requests, agencies and records in this repo and in the demo are
> fictional. Testnet only. No real money.

## Judge quickstart

1. **Tests, no keys:** `cargo test` at the repo root runs 20 contract tests.
2. **Committed wasm:** `sha256sum -c artifacts/SHA256SUMS`.
3. **Live app:** https://sunshine-escrow.vercel.app. Until `web/deployment.json` exists it shows labeled sample data.
4. **On-chain proof:** see "Testnet deployment" below. It reads _pending deploy_ until the deploy has run, and nothing on chain is claimed before then.

## Why this matters

Public-records requests are how reporters, researchers and ordinary people
find out what their government buys and does. Two things kill them:

1. **Cost.** Agencies charge copying, search and review fees. The person who
   files the request carries the whole bill, so the requests that matter to a
   whole town get filed by no one.
2. **Silence.** Agencies miss statutory deadlines all the time, and nobody
   keeps score. A missed deadline leaves no public trace.

Sunshine Escrow fixes both with one primitive. A town funds the request
together, and the money is held by code, not by a person: it goes to the
requester only when the records are produced, and goes back to the backers if
they are not. Either way, the outcome is public and permanent. The **Wall of
Silence** in the app lists every request an agency let lapse, and how many
days late it is.

## How it works

```
open_bounty ──► Open ──pledge──► Open ──submit_delivery──► Submitted ──confirm_delivery──► Delivered
                 │                                            │                         (escrow paid
                 │                                            └──reject_delivery──► Open  to requester)
                 │
                 └── deadline passes, no delivery ──mark_unanswered──► Unanswered ──refund──► backers repaid
                                                    (anyone, no auth)  (permanent on-chain record)
```

| Role | What they do |
| --- | --- |
| Requester | Files the request with the agency, opens the bounty, posts the SHA-256 and link of the produced records. Receives the escrow on delivery. |
| Backers | Pledge XLM into escrow before the deadline. Refunded if the request goes unanswered. |
| Arbiter | Checks a submitted delivery against the request and confirms or rejects it. In production: a newsroom, a press-freedom group, or a community multisig. |
| Anyone | Can mark an overdue request Unanswered. No permission needed. |

Design choices:

- **Hash, not hosting.** The contract stores the SHA-256 of the produced
  records plus a link. Anyone can download the published records and check the
  hash, so the documents that were paid for can't be quietly swapped later.
- **Delivery must be submitted before the deadline.** The arbiter may confirm
  it after the deadline, so a slow arbiter can't make the agency look late.
- **Typed errors.** Every function that can fail returns `Result<_, Error>`
  with nine named error codes, so wallets and the front end show real reasons.
- **Events for everything.** `opened`, `pledged`, `submitted`, `delivered`,
  `rejected`, `unanswered` and `refunded` are typed `#[contractevent]` events,
  ready for indexers and alerts.

## Stellar technology used

- **Soroban smart contract** in Rust on **soroban-sdk 30.1.0**, targeting
  **Protocol 30 ("Bell")**. stellar.org lists its testnet vote for Nov 3, 2026
  ([protocol upgrades](https://stellar.org/protocol-upgrades)). The
  same contract source compiled against soroban-sdk 27.0.6 (change the version
  in `Cargo.toml`) is included in `artifacts/` in case the network is still on
  Protocol 27 to 29. The deploy
  script reads the live protocol version and picks the right build.
- **Contract constructor** (`__constructor`) sets the pledge token when the
  contract is deployed, so there is no separate init call to front-run.
- **Stellar Asset Contract** for native XLM as the escrow token.
- **`#[contractevent]`** typed events and **`#[contracterror]`** typed errors.
- **Stellar RPC** (`simulateTransaction`, `prepareTransaction`,
  `sendTransaction`) from `@stellar/stellar-sdk` 16.4, and the **Freighter**
  wallet for signing in the browser.

## Testnet deployment

The live contract ID and every transaction hash from the demo seed are in
[`deployments/testnet.json`](deployments/testnet.json) once the deploy has
run. The seed script creates four fictional requests that cover every state:

| Demo request | Ends in state |
| --- | --- |
| A. Plate reader contracts, City of Port Calder PD (fictional) | Delivered, escrow paid out |
| B. Use-of-force records, Riverbend County Sheriff (fictional) | Open, raising money |
| C. Jail phone and commissary contracts, Halvern County (fictional) | Submitted, waiting for arbiter |
| D. Drone flight logs, Marrow Valley Public Safety (fictional) | Unanswered, one backer refunded |

<!-- DEPLOYMENT-START -->
Contract ID: _pending deploy_
<!-- DEPLOYMENT-END -->

## Repository layout

```
contracts/sunshine-escrow/   Soroban contract (src/lib.rs) and 20 unit tests (src/test.rs)
artifacts/                   Release wasm that gets deployed, with SHA256SUMS
scripts/deploy-and-seed.mjs  Deploys to testnet and seeds the demo requests
web/                         Static front end (no build step)
demo/sample-records.txt      Stand-in for a records production; its hash is posted on chain
deployments/testnet.json     Written by the deploy script when it runs. Not present in this repo yet, because the Sunshine contract deploy is pending.
```

## Run it

### Tests

```bash
cargo test
```

20 tests cover the delivered path, the unanswered and refund path, automatic
Unanswered on refund, reject and resubmit, every error case, paging, and auth
for each role. One test loads the committed release wasm from `artifacts/` and
runs both main paths through it.

### Build the wasm

soroban-sdk 28 and later must be built through the Stellar CLI:

```bash
cargo install --locked stellar-cli@30.1.0 --no-default-features
stellar contract build --package sunshine-escrow
sha256sum target/wasm32v1-none/release/sunshine_escrow.wasm   # compare with artifacts/SHA256SUMS
```

### Deploy to testnet and seed the demo

From GitHub, no local setup: open the repo's **Actions** tab, pick **Deploy to testnet**, press **Run workflow**. It runs the script below on GitHub's machines and commits `deployments/testnet.json` and `web/deployment.json` back to `main`.

Locally:

```bash
npm ci --prefix scripts
node scripts/deploy-and-seed.mjs
```

The script makes fresh throwaway accounts, funds them with friendbot, uploads
the wasm, deploys the contract, runs the four demo requests, and writes
`deployments/testnet.json` and `web/deployment.json`. It never writes a secret
key to disk. It needs network access to `soroban-testnet.stellar.org` and
`friendbot.stellar.org`.

### Front end

```bash
npx http-server web -p 8080      # or: python3 -m http.server -d web 8080
```

Open http://localhost:8080. Install [Freighter](https://www.freighter.app/),
switch it to Testnet, and fund the account at the
[Stellar Lab friendbot](https://lab.stellar.org/account/fund?$=network$id=testnet).
You can then open a request, pledge, post a delivery (the file's SHA-256 is
computed in your browser; the file never leaves it), confirm as arbiter, mark
overdue requests Unanswered, and refund. If the contract can't be reached, the
page shows clearly labeled sample data instead of breaking.

## Contract interface

| Function | Who signs | What it does |
| --- | --- | --- |
| `__constructor(token)` | deployer | Sets the pledge token |
| `open_bounty(requester, arbiter, title, agency, details, deadline) -> u32` | requester | Opens a bounty, returns its id |
| `pledge(backer, id, amount) -> i128` | backer | Moves tokens into escrow, returns the backer's total |
| `submit_delivery(id, doc_hash, doc_uri)` | requester | Posts the SHA-256 and link of the produced records |
| `confirm_delivery(id) -> i128` | arbiter | Releases the escrow to the requester |
| `reject_delivery(id)` | arbiter | Sends a delivery back to Open |
| `mark_unanswered(id)` | anyone | After the deadline, records the request as Unanswered |
| `refund(backer, id) -> i128` | backer | Returns the backer's pledge on an Unanswered request |
| `get_bounty(id)`, `list(start, limit)`, `count()`, `pledge_of(id, backer)`, `token()` | read only | Queries |

Errors: `NotFound=1, NotOpen=2, DeadlinePassed=3, DeadlineNotPassed=4,
InvalidAmount=5, NothingToRefund=6, NotSubmitted=7, InvalidDeadline=8,
AlreadyFinal=9`.

## What's next

- USDC and other Stellar assets as pledge tokens, chosen per bounty.
- Multisig arbiters and an appeal window before release.
- Partial releases when an agency produces records in batches.
- Alerts when a tracked agency's request is marked Unanswered.
- Pay-per-request access (x402) for an API that lets newsrooms and AI research
  agents query the Wall of Silence by agency.

## License

MIT

## Organizer checklist

- Public repo with full source: this repo. Contract source is in `contracts/sunshine-escrow/src/`, front end source is in `web/`, deploy and seed script is `scripts/deploy-and-seed.mjs`, and release wasm artifacts are in `artifacts/`.
- Who it is for: public-records requesters, community backers, reporters, researchers, and arbiters such as a newsroom or press-freedom group.
- How it works: see "How it works" and "Contract interface" above.
- Stellar proof, stated plainly: the Sunshine Escrow contract in this repo is not claimed as deployed yet. The deployment block above says "Contract ID: _pending deploy_", and there is no `deployments/testnet.json` in this repo yet. Do not score this repo as if a Sunshine contract ID or Sunshine transaction hashes exist. The companion FOIA Bounty Escrow build has separate deployed testnet proof in its own public repo: https://github.com/ezduzit501/foia-bounty-escrow, contract `CAUOHUHOTFDBRQ55DUJZMH5IOJFBPRRR6NFJ5YJP4N3ID23W5SZUTBU5`. That is a different contract and is not Sunshine deployment proof.
- Live link: https://sunshine-escrow.vercel.app. If the contract cannot be reached, the page shows clearly labeled sample data. All demo requests, agencies, and records are fictional.
- Video: no YouTube or Vimeo link is claimed in this README. Video is optional for this hackathon.
- Unfinished or mocked: Sunshine testnet deployment and seeding are unfinished in this repo, live demo data may be sample data, all agencies and records are fictional, testnet only, no real money, and no agency, newsroom, court, or mainnet integration is claimed.

## How to run

Environment variables: none required for tests or the static front end. No secrets are needed, and the deploy script never writes a secret key to disk. It creates fresh throwaway testnet accounts and needs network access to `soroban-testnet.stellar.org` and `friendbot.stellar.org`.

```bash
# Tests, from the repo root
cargo test

# Front end locally
python3 -m http.server -d web 8080
# open http://localhost:8080

# Deploy to testnet and seed fictional demo requests
npm ci --prefix scripts
node scripts/deploy-and-seed.mjs
```

The deploy command is the unfinished step in this repo. Until it has run and `deployments/testnet.json` exists, there is no Sunshine contract ID to verify.
