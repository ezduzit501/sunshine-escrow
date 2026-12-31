// Sunshine Escrow front-end configuration.
// The deploy step replaces CONTRACT_ID (or drops a deployment.json next to
// index.html with {"contractId": "C..."}; that file wins over this value).

export const CONTRACT_ID = "CONTRACT_ID_PLACEHOLDER";

export const RPC_URL = "https://soroban-testnet.stellar.org";

// Same string as StellarSdk.Networks.TESTNET.
export const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";

// Native XLM Stellar Asset Contract on testnet (what pledges are paid in).
export const NATIVE_TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

export const EXPLORER = "https://stellar.expert/explorer/testnet";

export const FRIENDBOT_URL = "https://lab.stellar.org/account/fund?$=network$id=testnet";

// Public source repository, shown in the footer.
export const REPO_URL = "https://github.com/ezduzit501/sunshine-escrow";

// Library sources, tried in order until one loads. The official UMD browser
// bundles (which set a window global) come first because they are the
// builds the Stellar SDK documents for browsers; esm.sh ES module builds are
// the fallback.
export const STELLAR_SDK_SOURCES = [
  { type: "umd", url: "https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@16.4.1/dist/stellar-sdk.min.js", global: "StellarSdk" },
  { type: "esm", url: "https://esm.sh/@stellar/stellar-sdk@16.4.1" },
  { type: "umd", url: "https://unpkg.com/@stellar/stellar-sdk@16.4.1/dist/stellar-sdk.min.js", global: "StellarSdk" },
];

export const FREIGHTER_SOURCES = [
  { type: "umd", url: "https://cdn.jsdelivr.net/npm/@stellar/freighter-api@6/build/index.min.js", global: "freighterApi" },
  { type: "esm", url: "https://esm.sh/@stellar/freighter-api@6" },
  { type: "umd", url: "https://unpkg.com/@stellar/freighter-api@6/build/index.min.js", global: "freighterApi" },
];
