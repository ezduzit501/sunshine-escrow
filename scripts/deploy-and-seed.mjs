// Deploys the Sunshine Escrow contract to Stellar testnet and seeds it with
// fictional demo requests that walk through every state:
//   Open -> Submitted -> Delivered, and Open -> Unanswered -> Refunded.
//
// Every account is a fresh throwaway testnet keypair funded by friendbot.
// No secret is written to disk. The public record of what happened
// (contract ID, wasm hash, every transaction hash) goes to
// deployments/testnet.json and web/deployment.json.
//
// Usage: node scripts/deploy-and-seed.mjs   (Node 20+)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  rpc,
} from "@stellar/stellar-sdk";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RPC_URL = process.env.RPC_URL || "https://soroban-testnet.stellar.org";
const FRIENDBOT = process.env.FRIENDBOT_URL || "https://friendbot.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const EXPLORER = "https://stellar.expert/explorer/testnet";
const XLM = 10_000_000n; // stroops per XLM

const server = new rpc.Server(RPC_URL);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const txs = [];

// ---------- helpers ----------

async function fund(label) {
  const kp = Keypair.random();
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(`${FRIENDBOT}?addr=${kp.publicKey()}`);
    if (res.ok) {
      log(`funded ${label}: ${kp.publicKey()}`);
      return kp;
    }
    log(`friendbot ${res.status} for ${label}, retry ${attempt}`);
    await sleep(3000 * attempt);
  }
  throw new Error(`friendbot failed for ${label}`);
}

async function submit(signer, op, label) {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(`${label}: send failed ${JSON.stringify(sent.errorResult ?? sent)}`);
  }
  const hash = sent.hash;
  for (let i = 0; i < 60; i++) {
    const got = await server.getTransaction(hash);
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      const value = got.returnValue ? scValToNative(got.returnValue) : null;
      txs.push({ label, hash, url: `${EXPLORER}/tx/${hash}`, ledger: got.ledger });
      log(`ok ${label} ${hash}`);
      return { hash, value };
    }
    if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`${label}: transaction ${hash} failed`);
    }
    await sleep(1500);
  }
  throw new Error(`${label}: timed out waiting for ${hash}`);
}

const u32 = (v) => nativeToScVal(v, { type: "u32" });
const u64 = (v) => nativeToScVal(BigInt(v), { type: "u64" });
const i128 = (v) => nativeToScVal(BigInt(v), { type: "i128" });
const str = (v) => nativeToScVal(v, { type: "string" });
const addr = (kp) => new Address(kp.publicKey()).toScVal();

function call(contractId, signer, method, args, label) {
  const op = new Contract(contractId).call(method, ...args);
  return submit(signer, op, label ?? method);
}

const nowSecs = () => Math.floor(Date.now() / 1000);
const sha256 = (buf) => createHash("sha256").update(buf).digest();

// ---------- main ----------

async function main() {
  const latest = await server.getLatestLedger();
  const protocol = Number(latest.protocolVersion);
  log(`testnet ledger ${latest.sequence}, protocol ${protocol}`);

  // The source in contracts/ targets soroban-sdk 30 (protocol 30). An identical
  // build against soroban-sdk 27 is kept for networks still on 27 to 29.
  const candidates = [
    { file: "artifacts/sunshine_escrow.wasm", minProtocol: 30, sdk: "30.1.0" },
    { file: "artifacts/sunshine_escrow.sdk27.wasm", minProtocol: 27, sdk: "27.0.6" },
  ];
  const pick = candidates.find((c) => protocol >= c.minProtocol);
  if (!pick) throw new Error(`testnet protocol ${protocol} is older than any build`);
  const wasm = readFileSync(join(ROOT, pick.file));
  const wasmHash = sha256(wasm);
  log(`using ${pick.file} (soroban-sdk ${pick.sdk}), sha256 ${wasmHash.toString("hex")}`);

  // Roles. In production the arbiter is a trusted newsroom or a community multisig.
  const requester = await fund("requester (demo newsroom)");
  const arbiter = await fund("arbiter (demo press-freedom group)");
  const backers = [];
  for (let i = 1; i <= 3; i++) backers.push(await fund(`backer ${i}`));

  // 1. Upload wasm and deploy with the native XLM asset contract as the pledge token.
  await submit(requester, Operation.uploadContractWasm({ wasm }), "upload wasm");
  const xlmSac = Asset.native().contractId(PASSPHRASE);
  const created = await submit(
    requester,
    Operation.createCustomContract({
      address: new Address(requester.publicKey()),
      wasmHash,
      salt: randomBytes(32),
      constructorArgs: [new Address(xlmSac).toScVal()],
    }),
    "deploy contract",
  );
  const contractId = created.value;
  log(`contract ${contractId}`);

  const open = async (title, agency, details, deadline, label) => {
    const r = await call(
      contractId,
      requester,
      "open_bounty",
      [addr(requester), addr(arbiter), str(title), str(agency), str(details), u64(deadline)],
      label,
    );
    return Number(r.value);
  };
  const pledge = (backer, id, xlm, label) =>
    call(contractId, backer, "pledge", [addr(backer), u32(id), i128(BigInt(xlm) * XLM)], label);

  // A. Delivered: funded, records produced, hash posted, arbiter releases funds.
  const idA = await open(
    "Plate reader contract and data-sharing agreements, 2024-2026",
    "City of Port Calder Police Department (fictional demo agency)",
    "All contracts, invoices and data-sharing agreements for automated license plate readers, plus the list of outside agencies with access.",
    nowSecs() + 21 * 86400,
    "A: open request",
  );
  await pledge(backers[0], idA, 150, "A: backer 1 pledges 150 XLM");
  await pledge(backers[1], idA, 60, "A: backer 2 pledges 60 XLM");
  const records = readFileSync(join(ROOT, "demo/sample-records.txt"));
  await call(
    contractId,
    requester,
    "submit_delivery",
    [u32(idA), nativeToScVal(sha256(records)), str("https://github.com/ezduzit501/sunshine-escrow/blob/main/demo/sample-records.txt")],
    "A: requester posts SHA-256 of delivered records",
  );
  await call(contractId, arbiter, "confirm_delivery", [u32(idA)], "A: arbiter confirms, escrow pays requester");

  // B. Open and raising money.
  const idB = await open(
    "Use-of-force reports and training records, 2021-2025",
    "Riverbend County Sheriff's Office (fictional demo agency)",
    "Annual use-of-force summaries, the current policy, and training completion records for sworn staff.",
    nowSecs() + 30 * 86400,
    "B: open request",
  );
  await pledge(backers[0], idB, 40, "B: backer 1 pledges 40 XLM");
  await pledge(backers[2], idB, 25, "B: backer 3 pledges 25 XLM");

  // C. Submitted, waiting for the arbiter.
  const idC = await open(
    "Jail phone and commissary vendor contracts",
    "Halvern County Detention Center (fictional demo agency)",
    "Current contracts with phone, video-visit and commissary vendors, including commission rates paid back to the county.",
    nowSecs() + 14 * 86400,
    "C: open request",
  );
  await pledge(backers[1], idC, 30, "C: backer 2 pledges 30 XLM");
  await call(
    contractId,
    requester,
    "submit_delivery",
    [u32(idC), nativeToScVal(sha256(Buffer.from("demo delivery for request C"))), str("https://example.org/demo-delivery-c")],
    "C: requester posts delivery, awaiting arbiter",
  );

  // D. Unanswered: short deadline passes with no records, anyone marks it,
  // a backer pulls their refund. The other backer's refund stays claimable.
  const deadlineD = nowSecs() + 75;
  const idD = await open(
    "Surveillance drone flight logs",
    "Marrow Valley Public Safety Department (fictional demo agency)",
    "Flight logs and retention policy for every drone flight in the past 12 months. Short deadline for the demo.",
    deadlineD,
    "D: open request (75 second deadline)",
  );
  await pledge(backers[2], idD, 20, "D: backer 3 pledges 20 XLM");
  await pledge(backers[0], idD, 10, "D: backer 1 pledges 10 XLM");
  while (nowSecs() < deadlineD + 20) {
    log(`waiting for request D deadline (${deadlineD + 20 - nowSecs()}s)`);
    await sleep(10_000);
  }
  await call(contractId, backers[1], "mark_unanswered", [u32(idD)], "D: anyone marks it Unanswered (on-chain record)");
  await call(contractId, backers[2], "refund", [addr(backers[2]), u32(idD)], "D: backer 3 refunded");

  const out = {
    network: "testnet",
    rpcUrl: RPC_URL,
    protocolVersion: protocol,
    sorobanSdk: pick.sdk,
    contractId,
    contractUrl: `${EXPLORER}/contract/${contractId}`,
    wasmFile: pick.file,
    wasmSha256: wasmHash.toString("hex"),
    pledgeToken: xlmSac,
    deployedAt: new Date().toISOString(),
    demoAccounts: {
      requester: requester.publicKey(),
      arbiter: arbiter.publicKey(),
      backers: backers.map((b) => b.publicKey()),
    },
    demoRequests: { delivered: idA, open: idB, submitted: idC, unanswered: idD },
    transactions: txs,
  };
  mkdirSync(join(ROOT, "deployments"), { recursive: true });
  writeFileSync(join(ROOT, "deployments/testnet.json"), JSON.stringify(out, null, 2) + "\n");
  writeFileSync(join(ROOT, "web/deployment.json"), JSON.stringify(out, null, 2) + "\n");
  log("wrote deployments/testnet.json and web/deployment.json");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
