// Sunshine Escrow web front end.
// Plain ES module, no build step. Talks to the Soroban contract through
// @stellar/stellar-sdk (reads via simulation, writes signed by Freighter).
// If the contract cannot be reached it falls back to clearly labeled sample
// data so the page never looks broken.

import {
  CONTRACT_ID,
  RPC_URL,
  NETWORK_PASSPHRASE,
  EXPLORER,
  FRIENDBOT_URL,
  REPO_URL,
  STELLAR_SDK_SOURCES,
  FREIGHTER_SOURCES,
} from "./config.js";

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const STROOPS_PER_XLM = 10_000_000n;
const PAGE_SIZE = 20;
const PLACEHOLDER_ID = "CONTRACT_ID_PLACEHOLDER";
const ZERO_HASH = "0".repeat(64);

// Contract error codes (#[contracterror] enum Error in the contract).
const CONTRACT_ERRORS = {
  1: ["NotFound", "That request does not exist."],
  2: ["NotOpen", "This request is not open for that action."],
  3: ["DeadlinePassed", "The deadline has already passed."],
  4: ["DeadlineNotPassed", "The deadline has not passed yet."],
  5: ["InvalidAmount", "The amount must be greater than zero."],
  6: ["NothingToRefund", "You have no pledge to refund on this request."],
  7: ["NotSubmitted", "No delivery has been submitted for this request."],
  8: ["InvalidDeadline", "The deadline must be in the future."],
  9: ["AlreadyFinal", "This request is already final."],
};

/* ------------------------------------------------------------------ */
/* App state                                                           */
/* ------------------------------------------------------------------ */

const state = {
  sdk: null, // StellarSdk namespace once loaded
  freighter: null, // freighter-api namespace once loaded
  server: null, // rpc.Server
  contractId: CONTRACT_ID,
  mode: "loading", // "loading" | "live" | "demo"
  demoReason: "",
  address: "", // connected Freighter address
  bounties: [], // normalized bounty objects
  pledges: new Map(), // bounty id -> bigint (connected user's pledge)
  filter: "all",
  busy: false,
};

/* ------------------------------------------------------------------ */
/* Small DOM helpers                                                   */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);

/** Create an element. All text goes through textContent (no innerHTML). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function shortAddr(addr) {
  if (!addr) return "";
  return addr.length > 12 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

function explorerLink(kind, id, label) {
  return h("a", { href: `${EXPLORER}/${kind}/${id}`, target: "_blank", rel: "noopener", class: "mono" }, label || shortAddr(id));
}

/** Only http(s) links are rendered as links; anything else is shown as text. */
function safeUrl(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Number, time and status formatting                                  */
/* ------------------------------------------------------------------ */

function toBigInt(v) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  return 0n;
}

/** Stroops (bigint) -> "12.5" style XLM string. */
function formatXlm(stroops) {
  const s = toBigInt(stroops);
  const neg = s < 0n;
  const abs = neg ? -s : s;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  const wholeStr = whole.toLocaleString("en-US");
  return `${neg ? "-" : ""}${wholeStr}${frac ? "." + frac : ""}`;
}

/** "12.5" -> 125000000n. Throws on bad input. */
function parseXlm(input) {
  const str = String(input).trim();
  if (!/^\d+(\.\d{0,7})?$/.test(str)) throw new Error("Enter an amount in XLM, up to 7 decimal places.");
  const [whole, frac = ""] = str.split(".");
  const stroops = BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0"));
  if (stroops <= 0n) throw new Error("The amount must be greater than zero.");
  return stroops;
}

const nowSec = () => Math.floor(Date.now() / 1000);

function formatDate(sec) {
  return new Date(Number(sec) * 1000).toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

/** Human countdown such as "3 days 4 hours left" or "overdue by 12 days". */
function describeDeadline(deadline) {
  const diff = Number(deadline) - nowSec();
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86400);
  const hours = Math.floor((abs % 86400) / 3600);
  const mins = Math.floor((abs % 3600) / 60);
  let span;
  if (days >= 1) span = `${days} day${days === 1 ? "" : "s"}${days < 7 && hours ? ` ${hours} hr` : ""}`;
  else if (hours >= 1) span = `${hours} hr ${mins} min`;
  else span = `${Math.max(mins, 1)} min`;
  return diff >= 0 ? `${span} left` : `overdue by ${span}`;
}

function daysLate(deadline) {
  return Math.max(0, Math.floor((nowSec() - Number(deadline)) / 86400));
}

/** The contract enum comes back as ["Open"]; accept plain strings too. */
function normalizeStatus(raw) {
  if (Array.isArray(raw)) return String(raw[0]);
  if (raw && typeof raw === "object") return String(Object.keys(raw)[0]);
  return String(raw || "Open");
}

function toHex(bytes) {
  if (!bytes) return ZERO_HASH;
  if (typeof bytes === "string") return bytes;
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Turn a raw scValToNative Bounty into the shape the UI uses. */
function normalizeBounty(raw) {
  const docHash = toHex(raw.doc_hash);
  return {
    id: Number(raw.id),
    requester: String(raw.requester),
    arbiter: String(raw.arbiter),
    title: String(raw.title ?? ""),
    agency: String(raw.agency ?? ""),
    details: String(raw.details ?? ""),
    deadline: Number(raw.deadline),
    openedAt: Number(raw.opened_at ?? 0),
    total: toBigInt(raw.total),
    backers: Number(raw.backers ?? 0),
    status: normalizeStatus(raw.status),
    docHash: docHash === ZERO_HASH ? "" : docHash,
    docUri: String(raw.doc_uri ?? ""),
    deliveredAt: Number(raw.delivered_at ?? 0),
    refunded: toBigInt(raw.refunded),
  };
}

/* ------------------------------------------------------------------ */
/* Sample data (shown when the contract cannot be reached)             */
/* ------------------------------------------------------------------ */

function demoBounties() {
  const day = 86400;
  const t = nowSec();
  const G = (c) => "G" + c.repeat(55); // fictional, clearly fake addresses
  return [
    {
      id: 1,
      requester: G("A"),
      arbiter: G("B"),
      title: "Use-of-force reports, 2024 to 2025",
      agency: "Riverbend County Sheriff's Office",
      details: "All use-of-force incident reports and the annual summary filed with the county board, January 2024 through June 2025.",
      deadline: t + 9 * day + 4 * 3600,
      openedAt: t - 5 * day,
      total: 1_850n * STROOPS_PER_XLM,
      backers: 23,
      status: "Open",
      docHash: "",
      docUri: "",
      deliveredAt: 0,
      refunded: 0n,
    },
    {
      id: 2,
      requester: G("C"),
      arbiter: G("D"),
      title: "Fare camera vendor contract and amendments",
      agency: "Port Calder Transit Authority",
      details: "The signed contract, all amendments and invoices for the onboard fare camera system.",
      deadline: t - 12 * day,
      openedAt: t - 40 * day,
      total: 640n * STROOPS_PER_XLM + 5_000_000n,
      backers: 11,
      status: "Delivered",
      docHash: "9f2c4d0b7a1e6f3358c2a9e47d10b6c5e8f7a3d2c1b0e9f8a7d6c5b4a3e2f1d0",
      docUri: "https://example.org/records/port-calder-fare-cameras.pdf",
      deliveredAt: t - 15 * day,
      refunded: 0n,
    },
    {
      id: 3,
      requester: G("E"),
      arbiter: G("F"),
      title: "Water main inspection logs, Eastside district",
      agency: "Harlow Flats Public Works Department",
      details: "Inspection and repair logs for water mains in the Eastside district for the last three years.",
      deadline: t - 21 * day,
      openedAt: t - 51 * day,
      total: 312n * STROOPS_PER_XLM,
      backers: 7,
      status: "Unanswered",
      docHash: "",
      docUri: "",
      deliveredAt: 0,
      refunded: 120n * STROOPS_PER_XLM,
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Library loading (ESM first, UMD bundle fallback)                    */
/* ------------------------------------------------------------------ */

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = url;
    s.async = true;
    s.crossOrigin = "anonymous";
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Could not load ${url}`));
    document.head.append(s);
  });
}

/** Try each source until one yields a namespace that passes `isValid`. */
async function loadLibrary(sources, isValid) {
  let lastError;
  for (const src of sources) {
    try {
      let ns;
      if (src.type === "esm") {
        const mod = await import(/* @vite-ignore */ src.url);
        ns = isValid(mod) ? mod : mod.default;
      } else {
        if (!window[src.global]) await loadScript(src.url);
        ns = window[src.global];
        if (ns && !isValid(ns) && ns.default) ns = ns.default;
      }
      if (ns && isValid(ns)) return ns;
      lastError = new Error(`Unexpected exports from ${src.url}`);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("No library source worked");
}

const isStellarSdk = (m) => !!(m && m.rpc && m.rpc.Server && m.Contract && m.TransactionBuilder && m.scValToNative);
const isFreighter = (m) => !!(m && typeof m.requestAccess === "function" && typeof m.signTransaction === "function");

async function ensureSdk() {
  if (!state.sdk) {
    state.sdk = await loadLibrary(STELLAR_SDK_SOURCES, isStellarSdk);
    state.server = new state.sdk.rpc.Server(RPC_URL, { allowHttp: RPC_URL.startsWith("http://") });
  }
  return state.sdk;
}

async function ensureFreighter() {
  if (!state.freighter) state.freighter = await loadLibrary(FREIGHTER_SOURCES, isFreighter);
  return state.freighter;
}

/** Optional ./deployment.json written by the deploy script. */
async function loadDeployment() {
  try {
    const res = await fetch("./deployment.json", { cache: "no-store" });
    if (!res.ok) return null;
    const json = await res.json();
    const id = json.contractId || json.contract_id || json.CONTRACT_ID;
    return typeof id === "string" && /^C[A-Z2-7]{55}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* ScVal argument helpers                                              */
/* ------------------------------------------------------------------ */

const arg = {
  u32: (v) => state.sdk.nativeToScVal(Number(v), { type: "u32" }),
  u64: (v) => state.sdk.nativeToScVal(BigInt(v), { type: "u64" }),
  i128: (v) => state.sdk.nativeToScVal(BigInt(v), { type: "i128" }),
  str: (v) => state.sdk.nativeToScVal(String(v), { type: "string" }),
  addr: (v) => new state.sdk.Address(v).toScVal(),
  bytes: (u8) => state.sdk.nativeToScVal(u8), // Uint8Array -> scvBytes (BytesN<32>)
};

/* ------------------------------------------------------------------ */
/* Contract calls                                                      */
/* ------------------------------------------------------------------ */

/** Pull "Error(Contract, #N)" out of any RPC / simulation error text. */
function friendlyError(err) {
  const text = typeof err === "string" ? err : err?.message || String(err);
  const m = text.match(/Error\(Contract, #(\d+)\)/);
  if (m && CONTRACT_ERRORS[m[1]]) {
    const [name, msg] = CONTRACT_ERRORS[m[1]];
    return `${msg} (${name})`;
  }
  if (/User declined|rejected/i.test(text)) return "You declined the request in Freighter.";
  if (/Account not found|not found.*account/i.test(text)) {
    return "This account does not exist on testnet yet. Fund it with test XLM first.";
  }
  if (/balance|insufficient|resulting balance/i.test(text)) return "Not enough test XLM for this transaction.";
  if (/HostError: Error\(Auth/.test(text)) return "This wallet is not authorized for that action.";
  return text.length > 300 ? text.slice(0, 300) + "…" : text;
}

/** Build an unsigned invocation transaction. */
function buildInvokeTx(source, method, args) {
  const { TransactionBuilder, Contract, BASE_FEE } = state.sdk;
  return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(new Contract(state.contractId).call(method, ...args))
    .setTimeout(60)
    .build();
}

/** Read-only call: simulate with a throwaway source account. */
async function readContract(method, ...args) {
  const { Account, Keypair, rpc, scValToNative } = state.sdk;
  const source = new Account(Keypair.random().publicKey(), "0");
  const tx = buildInvokeTx(source, method, args);
  const sim = await state.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(friendlyError(sim.error));
  const retval = sim.result?.retval;
  return retval ? scValToNative(retval) : undefined;
}

/** Signed call through Freighter. Reports progress through `onStep`. */
async function writeContract(method, args, onStep = () => {}) {
  const { TransactionBuilder, rpc, scValToNative } = state.sdk;
  if (!state.address) throw new Error("Connect your Freighter wallet first.");
  const freighter = await ensureFreighter();

  onStep("Preparing transaction");
  const account = await state.server.getAccount(state.address);
  const tx = buildInvokeTx(account, method, args);
  const prepared = await state.server.prepareTransaction(tx); // simulates; throws on contract error

  onStep("Waiting for your signature in Freighter");
  const signed = await freighter.signTransaction(prepared.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
    address: state.address,
  });
  if (signed?.error) throw new Error(signed.error.message || String(signed.error));
  const signedXdr = typeof signed === "string" ? signed : signed.signedTxXdr;
  const signedTx = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);

  onStep("Submitting to the network");
  const sent = await state.server.sendTransaction(signedTx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    const detail = sent.errorResult ? sent.errorResult.result().switch().name : sent.status;
    throw new Error(`Network rejected the transaction: ${detail}`);
  }
  const hash = sent.hash;

  onStep("Waiting for confirmation", hash);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const res = await state.server.getTransaction(hash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { hash, value: res.returnValue ? scValToNative(res.returnValue) : undefined };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      const err = new Error("The transaction failed on-chain.");
      err.hash = hash;
      throw err;
    }
  }
  const err = new Error("Timed out waiting for confirmation. Check the explorer.");
  err.hash = hash;
  throw err;
}

/** Fetch every bounty, 20 at a time (ids start at 1; list is id-based). */
async function fetchAllBounties() {
  const count = Number(await readContract("count"));
  const out = [];
  for (let start = 1; start <= count; start += PAGE_SIZE) {
    const page = await readContract("list", arg.u32(start), arg.u32(PAGE_SIZE));
    for (const raw of page || []) out.push(normalizeBounty(raw));
  }
  return out.sort((a, b) => b.id - a.id);
}

/** Connected user's pledge on each bounty. Failures count as zero. */
async function fetchMyPledges(bounties) {
  const pledges = new Map();
  if (!state.address || state.mode !== "live") return pledges;
  await Promise.all(
    bounties.map(async (b) => {
      try {
        const v = toBigInt(await readContract("pledge_of", arg.u32(b.id), arg.addr(state.address)));
        if (v > 0n) pledges.set(b.id, v);
      } catch {
        /* ignore */
      }
    }),
  );
  return pledges;
}

/* ------------------------------------------------------------------ */
/* Data loading                                                        */
/* ------------------------------------------------------------------ */

function useDemo(reason) {
  state.mode = "demo";
  state.demoReason = reason;
  state.bounties = demoBounties();
  state.pledges = new Map();
}

async function refresh() {
  if (state.contractId === PLACEHOLDER_ID) {
    useDemo("No contract is configured yet.");
  } else {
    try {
      await ensureSdk();
      state.bounties = await fetchAllBounties();
      state.mode = "live";
      state.pledges = await fetchMyPledges(state.bounties);
    } catch (err) {
      console.error("Contract read failed:", err);
      useDemo(friendlyError(err));
    }
  }
  render();
}

/* ------------------------------------------------------------------ */
/* Transaction status panel                                            */
/* ------------------------------------------------------------------ */

function showStatus(kind, message, hash) {
  const panel = $("#tx-status");
  panel.replaceChildren(
    h("div", { class: `tx-msg tx-${kind}` },
      h("strong", {}, kind === "ok" ? "Confirmed. " : kind === "err" ? "Error. " : "Working. "),
      message,
      hash ? h("span", {}, " ", explorerLink("tx", hash, "View transaction")) : null,
    ),
    h("button", { class: "tx-close", type: "button", "aria-label": "Dismiss", onclick: () => panel.replaceChildren() }, "Close"),
  );
  panel.hidden = false;
}

/** Run a contract write with progress, error display and a refresh after. */
async function runTx(label, method, args) {
  if (state.mode !== "live") {
    showStatus("err", "This is sample data. Actions work once the page is connected to the deployed contract.");
    return null;
  }
  if (state.busy) return null;
  state.busy = true;
  document.body.classList.add("is-busy");
  try {
    await ensureSdk();
    const result = await writeContract(method, args, (step, hash) => showStatus("info", `${label}: ${step}…`, hash));
    showStatus("ok", `${label} done.`, result.hash);
    await refresh();
    return result;
  } catch (err) {
    console.error(err);
    showStatus("err", `${label} failed: ${friendlyError(err)}`, err.hash);
    return null;
  } finally {
    state.busy = false;
    document.body.classList.remove("is-busy");
  }
}

/* ------------------------------------------------------------------ */
/* Wallet                                                              */
/* ------------------------------------------------------------------ */

async function connectWallet() {
  try {
    const f = await ensureFreighter();
    const conn = await f.isConnected();
    const connected = typeof conn === "boolean" ? conn : conn?.isConnected;
    if (!connected) {
      showStatus("err", "Freighter was not detected. Install the Freighter browser extension, switch it to Testnet, then try again.");
      return;
    }
    const access = await f.requestAccess();
    if (access?.error) throw new Error(access.error.message || String(access.error));
    state.address = typeof access === "string" ? access : access.address;
    await checkNetwork(f);
    await refresh();
  } catch (err) {
    showStatus("err", `Could not connect the wallet: ${friendlyError(err)}`);
  }
}

/** Warn if Freighter is pointed at a network other than testnet. */
async function checkNetwork(f) {
  try {
    const net = await f.getNetwork();
    if (net?.networkPassphrase && net.networkPassphrase !== NETWORK_PASSPHRASE) {
      showStatus("err", `Freighter is on ${net.network || "another network"}. Switch it to Testnet.`);
    }
  } catch {
    /* older versions: ignore */
  }
}

/** Reconnect silently if this site was already allowed in Freighter. */
async function restoreWallet() {
  try {
    const f = await ensureFreighter();
    const allowed = await f.isAllowed?.();
    if (!(allowed === true || allowed?.isAllowed)) return;
    const res = await f.getAddress();
    const addr = typeof res === "string" ? res : res?.address;
    if (addr) state.address = addr;
  } catch {
    /* no wallet: fine */
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function render() {
  renderHeader();
  renderBanner();
  renderFilters();
  renderBounties();
  renderWall();
  renderOpenForm();
}

function renderHeader() {
  const contract = $("#contract-link");
  if (state.contractId === PLACEHOLDER_ID) contract.replaceChildren(h("span", { class: "mono" }, "not deployed yet"));
  else contract.replaceChildren(explorerLink("contract", state.contractId));

  const btn = $("#connect-btn");
  btn.textContent = state.address ? `Connected ${shortAddr(state.address)}` : "Connect Freighter";
  btn.classList.toggle("connected", !!state.address);
  btn.title = state.address || "Connect your Freighter wallet (Testnet)";
}

function renderBanner() {
  const banner = $("#demo-banner");
  if (state.mode === "demo") {
    banner.hidden = false;
    banner.replaceChildren(h("div", {},
      h("strong", {}, "Showing sample data: could not reach the contract."),
      " The requests below are fictional and actions are disabled. ",
      state.demoReason ? h("span", { class: "muted" }, `(${state.demoReason})`) : null,
      " ",
      h("button", { type: "button", class: "link-btn", onclick: () => refresh() }, "Retry"),
    ));
  } else banner.hidden = true;
}

function renderFilters() {
  const counts = { all: state.bounties.length, Open: 0, Submitted: 0, Delivered: 0, Unanswered: 0 };
  for (const b of state.bounties) counts[b.status] = (counts[b.status] || 0) + 1;
  const options = [
    ["all", "All"],
    ["Open", "Open"],
    ["Delivered", "Delivered"],
    ["Unanswered", "Unanswered"],
  ];
  $("#filters").replaceChildren(
    ...options.map(([key, label]) => {
      const n = key === "Open" ? counts.Open + counts.Submitted : counts[key] || 0;
      return h("button", {
        type: "button",
        class: `filter${state.filter === key ? " active" : ""}`,
        "aria-pressed": state.filter === key ? "true" : "false",
        onclick: () => { state.filter = key; renderFilters(); renderBounties(); },
      }, `${label} (${n})`);
    }),
  );
}

function filteredBounties() {
  if (state.filter === "all") return state.bounties;
  if (state.filter === "Open") return state.bounties.filter((b) => b.status === "Open" || b.status === "Submitted");
  return state.bounties.filter((b) => b.status === state.filter);
}

function renderBounties() {
  const list = $("#bounty-list");
  if (state.mode === "loading") {
    list.replaceChildren(h("p", { class: "muted" }, "Loading requests from the contract…"));
    return;
  }
  const items = filteredBounties();
  if (!items.length) {
    list.replaceChildren(h("p", { class: "empty" }, state.bounties.length
      ? "No requests match this filter."
      : "No requests yet. Open the first one below."));
    return;
  }
  list.replaceChildren(...items.map(bountyCard));
}

const STATUS_LABEL = {
  Open: "Open",
  Submitted: "Delivery submitted",
  Delivered: "Delivered",
  Unanswered: "Unanswered",
};

function bountyCard(b) {
  const overdue = nowSec() >= b.deadline;
  const escrow = b.total - b.refunded;
  const mine = state.pledges.get(b.id) || 0n;

  return h("article", { class: `card status-${b.status.toLowerCase()}`, id: `bounty-${b.id}` },
    h("header", { class: "card-head" },
      h("span", { class: "card-id mono" }, `No. ${String(b.id).padStart(3, "0")}`),
      h("span", { class: `pill pill-${b.status.toLowerCase()}` }, STATUS_LABEL[b.status] || b.status),
    ),
    h("h3", { class: "card-title" }, b.title || "Untitled request"),
    h("p", { class: "card-agency" }, b.agency),
    b.details ? h("p", { class: "card-details" }, b.details) : null,

    h("dl", { class: "facts" },
      fact("Raised", `${formatXlm(b.total)} XLM`),
      fact("Backers", String(b.backers)),
      b.refunded > 0n ? fact("Refunded", `${formatXlm(b.refunded)} XLM`) : null,
      b.status !== "Delivered" && b.refunded > 0n ? fact("In escrow", `${formatXlm(escrow)} XLM`) : null,
      fact("Deadline", h("span", {},
        formatDate(b.deadline), h("br"),
        h("span", { class: `countdown${overdue && b.status !== "Delivered" ? " late" : ""}`, dataset: b.status === "Delivered" ? {} : { deadline: String(b.deadline) } },
          b.status === "Delivered" ? "records delivered" : describeDeadline(b.deadline)),
      )),
      fact("Requester", addrCell(b.requester)),
      fact("Arbiter", addrCell(b.arbiter)),
      mine > 0n ? fact("Your pledge", `${formatXlm(mine)} XLM`) : null,
    ),

    b.docHash ? deliveryBlock(b) : null,
    actionsFor(b, { overdue, mine }),
  );
}

function fact(label, value) {
  return h("div", { class: "fact" }, h("dt", {}, label), h("dd", {}, value));
}

function addrCell(addr) {
  const you = state.address && addr === state.address;
  const link = state.mode === "live" ? explorerLink("account", addr) : h("span", { class: "mono" }, shortAddr(addr));
  return h("span", {}, link, you ? h("span", { class: "you" }, " (you)") : null);
}

function deliveryBlock(b) {
  const url = safeUrl(b.docUri);
  return h("div", { class: "delivery" },
    h("div", { class: "delivery-label" }, b.status === "Delivered" ? "Delivered records" : "Submitted records, awaiting arbiter"),
    h("div", { class: "hash mono", title: "SHA-256 of the delivered file" }, `SHA-256 ${b.docHash}`),
    b.docUri ? (url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, "Open the records") : h("span", { class: "mono" }, b.docUri)) : null,
    b.deliveredAt ? h("div", { class: "muted small" }, `Confirmed ${formatDate(b.deliveredAt)}`) : null,
  );
}

/* ----------------------------- actions ------------------------------ */

function actionsFor(b, { overdue, mine }) {
  const wrap = h("div", { class: "actions" });
  const isRequester = state.address && state.address === b.requester;
  const isArbiter = state.address && state.address === b.arbiter;
  const acceptsPledges = (b.status === "Open" || b.status === "Submitted") && !overdue;

  if (acceptsPledges) wrap.append(pledgeForm(b));
  if (isRequester && acceptsPledges) wrap.append(deliveryForm(b));
  if (isArbiter && b.status === "Submitted") {
    wrap.append(h("div", { class: "btn-row" },
      h("button", { type: "button", class: "btn", onclick: () => runTx(`Confirm delivery on No. ${b.id}`, "confirm_delivery", [arg.u32(b.id)]) }, "Confirm delivery and release funds"),
      h("button", { type: "button", class: "btn btn-ghost", onclick: () => runTx(`Reject delivery on No. ${b.id}`, "reject_delivery", [arg.u32(b.id)]) }, "Reject delivery"),
    ));
  }
  if (b.status === "Open" && overdue) {
    wrap.append(h("div", { class: "btn-row" },
      h("button", { type: "button", class: "btn btn-alert", onclick: () => runTx(`Mark No. ${b.id} unanswered`, "mark_unanswered", [arg.u32(b.id)]) }, "Mark unanswered"),
      h("span", { class: "muted small" }, "Deadline passed with no records. Anyone can record this on-chain."),
    ));
  }
  const refundable = mine > 0n && (b.status === "Unanswered" || (b.status === "Open" && overdue));
  if (refundable) {
    wrap.append(h("div", { class: "btn-row" },
      h("button", { type: "button", class: "btn btn-ghost", onclick: () => runTx(`Refund from No. ${b.id}`, "refund", [arg.addr(state.address), arg.u32(b.id)]) }, `Refund my ${formatXlm(mine)} XLM`),
    ));
  }
  if (state.mode === "demo" && acceptsPledges) {
    wrap.append(h("p", { class: "muted small" }, "Sample request. Actions are disabled."));
  } else if (!state.address && acceptsPledges) {
    wrap.append(h("p", { class: "muted small" }, "Connect Freighter to pledge."));
  }
  return wrap.childNodes.length ? wrap : null;
}

function pledgeForm(b) {
  const input = h("input", {
    type: "text", inputmode: "decimal", name: "amount", placeholder: "XLM", "aria-label": "Pledge amount in XLM", class: "amount", autocomplete: "off",
  });
  return h("form", {
    class: "inline-form",
    onsubmit: (e) => {
      e.preventDefault();
      let stroops;
      try { stroops = parseXlm(input.value); } catch (err) { showStatus("err", err.message); return; }
      runTx(`Pledge ${formatXlm(stroops)} XLM to No. ${b.id}`, "pledge", [arg.addr(state.address), arg.u32(b.id), arg.i128(stroops)]);
    },
  },
  input,
  h("button", { type: "submit", class: "btn" }, "Pledge"),
  );
}

/** Requester: pick the delivered file, hash it in the browser, post hash + URL. */
function deliveryForm(b) {
  let hashBytes = null;
  const hashOut = h("div", { class: "hash mono small muted" }, "No file chosen. The file never leaves your computer; only its SHA-256 is posted.");
  const file = h("input", {
    type: "file", "aria-label": "Delivered records file",
    onchange: async () => {
      const f = file.files?.[0];
      if (!f) return;
      hashOut.textContent = "Hashing…";
      hashBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()));
      hashOut.textContent = `SHA-256 ${toHex(hashBytes)}`;
    },
  });
  const uri = h("input", { type: "url", placeholder: "https://… where the records are published", "aria-label": "Records URL" });

  return h("details", { class: "subform" },
    h("summary", {}, "Submit delivery (requester)"),
    h("form", {
      onsubmit: (e) => {
        e.preventDefault();
        if (!hashBytes) { showStatus("err", "Choose the delivered file first so its SHA-256 can be computed."); return; }
        if (uri.value && !safeUrl(uri.value)) { showStatus("err", "Enter a full http(s) URL, or leave it empty."); return; }
        runTx(`Submit delivery for No. ${b.id}`, "submit_delivery", [arg.u32(b.id), arg.bytes(hashBytes), arg.str(uri.value.trim())]);
      },
    },
    h("label", {}, "Records file", file),
    hashOut,
    h("label", {}, "Public URL", uri),
    h("button", { type: "submit", class: "btn" }, "Post hash on-chain"),
    ),
  );
}

/* --------------------------- wall of silence ------------------------ */

function renderWall() {
  const wall = $("#wall-list");
  const unanswered = state.bounties.filter((b) => b.status === "Unanswered").sort((a, b) => a.deadline - b.deadline);
  const overdueOpen = state.bounties.filter((b) => b.status === "Open" && nowSec() >= b.deadline);

  const rows = unanswered.map((b) =>
    h("li", { class: "wall-row" },
      h("span", { class: "wall-agency" }, b.agency),
      h("span", { class: "wall-title" }, b.title),
      h("span", { class: "wall-late" }, `${daysLate(b.deadline)} days past deadline`),
      h("span", { class: "wall-meta muted small" }, `Due ${formatDate(b.deadline)}. ${formatXlm(b.total)} XLM from ${b.backers} backers.`),
    ));

  const pending = overdueOpen.length
    ? h("p", { class: "muted small" }, `${overdueOpen.length} more ${overdueOpen.length === 1 ? "request is" : "requests are"} past deadline and can be marked unanswered.`)
    : null;

  wall.replaceChildren(
    ...[rows.length ? h("ol", { class: "wall" }, ...rows) : h("p", { class: "empty" }, "No missed deadlines on record yet."), pending].filter(Boolean),
  );
}

/* --------------------------- open request form ---------------------- */

function renderOpenForm() {
  const arbiter = $("#f-arbiter");
  if (state.address && !arbiter.value) arbiter.value = state.address;
  const note = $("#open-note");
  note.textContent = state.mode !== "live"
    ? "Opening a request needs the deployed contract and a connected wallet."
    : state.address ? `Requests open from ${shortAddr(state.address)}.` : "Connect Freighter to open a request.";
}

function setupOpenForm() {
  const form = $("#open-form");
  const deadline = $("#f-deadline");
  // Default: 20 business days is a common statutory window; use 30 days.
  const d = new Date(Date.now() + 30 * 86400 * 1000);
  d.setMinutes(0, 0, 0);
  deadline.value = toLocalInput(d);
  deadline.min = toLocalInput(new Date(Date.now() + 5 * 60 * 1000));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = $("#f-title").value.trim();
    const agency = $("#f-agency").value.trim();
    const details = $("#f-details").value.trim();
    const arbiter = $("#f-arbiter").value.trim();
    const when = Math.floor(new Date(deadline.value).getTime() / 1000);

    if (!title || !agency) return showStatus("err", "Title and agency are required.");
    if (!Number.isFinite(when) || when <= nowSec() + 60) return showStatus("err", "Pick a deadline in the future.");
    if (state.mode === "live" && !state.address) return showStatus("err", "Connect Freighter first.");
    if (state.mode === "live" && !isValidAccount(arbiter)) return showStatus("err", "The arbiter must be a Stellar address (G… or C…).");

    const result = await runTx("Open request", "open_bounty", [
      arg.addr(state.address), arg.addr(arbiter), arg.str(title), arg.str(agency), arg.str(details), arg.u64(when),
    ]);
    if (result) {
      form.reset();
      setupDeadlineDefault();
      showStatus("ok", `Request No. ${result.value ?? ""} is open.`, result.hash);
      state.filter = "all";
      render();
      document.getElementById(`bounty-${result.value}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  });

  function setupDeadlineDefault() {
    deadline.value = toLocalInput(d);
    if (state.address) $("#f-arbiter").value = state.address;
  }
}

function isValidAccount(a) {
  return /^[GC][A-Z2-7]{55}$/.test(a);
}

/** Date -> value for <input type="datetime-local"> in local time. */
function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/* ------------------------------------------------------------------ */
/* Live countdowns                                                     */
/* ------------------------------------------------------------------ */

function tickCountdowns() {
  for (const el of document.querySelectorAll(".countdown[data-deadline]")) {
    const dl = Number(el.dataset.deadline);
    el.textContent = describeDeadline(dl);
    el.classList.toggle("late", nowSec() >= dl);
  }
}

/* ------------------------------------------------------------------ */
/* Startup                                                             */
/* ------------------------------------------------------------------ */

async function main() {
  $("#friendbot-link").href = FRIENDBOT_URL;
  const repo = $("#repo-link");
  if (REPO_URL && REPO_URL !== "REPO_URL") repo.href = REPO_URL;
  else repo.removeAttribute("href");

  $("#connect-btn").addEventListener("click", () => (state.address ? refresh() : connectWallet()));
  $("#refresh-btn").addEventListener("click", () => refresh());
  setupOpenForm();
  render(); // loading state

  const deployed = await loadDeployment();
  if (deployed) state.contractId = deployed;

  // Don't let a slow wallet library hold up the list.
  await Promise.race([restoreWallet(), new Promise((r) => setTimeout(r, 2500))]);
  await refresh();
  setInterval(tickCountdowns, 30_000);
}

main();

// Exposed for tests and the browser console.
export const __test = { state, formatXlm, parseXlm, describeDeadline, normalizeBounty, normalizeStatus, friendlyError, demoBounties, refresh, render };
