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

No Sunshine contract ID or transaction hash is claimed yet. README deployment block says pending deploy and `deployments/testnet.json` is not in this repo yet. Companion FOIA Bounty Escrow deployed proof is separate: contract `CAUOHUHOTFDBRQ55DUJZMH5IOJFBPRRR6NFJ5YJP4N3ID23W5SZUTBU5` in https://github.com/ezduzit501/foia-bounty-escrow

## Honest limits

Sunshine deployment is unfinished. Demo agencies, requests, and records are fictional, sample data may be shown, testnet only, no real money, no agency or mainnet integration claimed.

## Video

Demo videos are optional for this hackathon. No YouTube or Vimeo link is claimed in this repo unless the README lists one. Any `demo-60s.mp4` file in the repo root is a local demo file, not a hosted video link.
