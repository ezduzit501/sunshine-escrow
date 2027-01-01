# AGENTS.md: Sunshine Escrow

For judges and coding agents verifying this Stellar Hacks: Full Orbit submission.

## How to run

Live app: https://sunshine-escrow.vercel.app (sample data is labeled if the contract cannot be reached)

```bash
cargo test
python3 -m http.server -d web 8080
# open http://localhost:8080
```

Deploy and seed, the unfinished step:

```bash
npm ci --prefix scripts
node scripts/deploy-and-seed.mjs
```

Environment variables: none required. Do not add secrets, seed phrases, or private keys to this repo or to any command you run from it. Testnet only, no real money.

## Stellar proof

Sunshine Escrow is deployed on testnet. `sunshine-escrow` contract ID: `CBER6TQU7DSZO3GFQEIDL25JTSHS3UUGXFB5L7S2KCQREFWOEWL2QUNS` (https://stellar.expert/explorer/testnet/contract/CBER6TQU7DSZO3GFQEIDL25JTSHS3UUGXFB5L7S2KCQREFWOEWL2QUNS). Deploy transaction: `5c1f1756016b4bca4c87b8c70e6157cd2e9a3ea32970129c20bdd50df0857c26`. All 18 transactions are in `deployments/testnet.json`. Companion FOIA Bounty Escrow is a different, earlier contract: `CAUOHUHOTFDBRQ55DUJZMH5IOJFBPRRR6NFJ5YJP4N3ID23W5SZUTBU5` in https://github.com/ezduzit501/foia-bounty-escrow

## Honest limits

Sunshine deployment is unfinished. Demo agencies, requests, and records are fictional, sample data may be shown, testnet only, no real money, no agency or mainnet integration claimed.

## Video

Demo videos are optional for this hackathon. No YouTube or Vimeo link is claimed in this repo unless the README lists one. Any `demo-60s.mp4` file in the repo root is a local demo file, not a hosted video link.
