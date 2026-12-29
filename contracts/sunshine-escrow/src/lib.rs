//! # Sunshine Escrow
//!
//! Crowdfunded public-records (FOIA / sunshine law) requests on Stellar.
//!
//! A requester opens a *bounty* for a records request filed with a public
//! agency, naming an arbiter and a statutory response deadline. Anyone can
//! pledge tokens (testnet XLM via its Stellar Asset Contract) into escrow.
//!
//! * If the agency produces the records before the deadline, the requester
//!   posts the SHA-256 of the produced records and where they are published
//!   (`submit_delivery`). The arbiter checks it and either releases the whole
//!   escrow to the requester (`confirm_delivery`) or sends the bounty back to
//!   `Open` (`reject_delivery`).
//! * If the deadline passes with no delivery submitted, anyone can call
//!   `mark_unanswered`. That emits a permanent on-chain `unanswered` event, a
//!   public record that the agency missed its deadline, and every backer can
//!   take their pledge back with `refund`.
//!
//! Bounty state lives in persistent storage; the token address and the bounty
//! counter live in instance storage. TTLs are extended on every touch so
//! testnet entries stay alive.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, String, Vec,
};

/// Persistent entries are bumped to this many ledgers when they drop below
/// [`TTL_THRESHOLD`].
const TTL_EXTEND_TO: u32 = 500_000;
const TTL_THRESHOLD: u32 = 100_000;
/// Maximum page size for [`SunshineEscrow::list`].
const MAX_PAGE: u32 = 20;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Accepting pledges; waiting for the agency.
    Open,
    /// Requester posted a delivery; waiting for the arbiter.
    Submitted,
    /// Arbiter confirmed; escrow paid to the requester. Final.
    Delivered,
    /// Deadline passed with no delivery. Backers can refund. Final.
    Unanswered,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Bounty {
    pub id: u32,
    pub requester: Address,
    pub arbiter: Address,
    pub title: String,
    pub agency: String,
    pub details: String,
    pub deadline: u64,
    pub opened_at: u64,
    pub total: i128,
    pub backers: u32,
    pub status: Status,
    pub doc_hash: BytesN<32>,
    pub doc_uri: String,
    pub delivered_at: u64,
    pub refunded: i128,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    NotOpen = 2,
    DeadlinePassed = 3,
    DeadlineNotPassed = 4,
    InvalidAmount = 5,
    NothingToRefund = 6,
    NotSubmitted = 7,
    InvalidDeadline = 8,
    AlreadyFinal = 9,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Instance: pledge token address.
    Token,
    /// Instance: number of bounties opened (last id).
    Counter,
    /// Persistent: bounty by id.
    Bounty(u32),
    /// Persistent: amount currently pledged by a backer to a bounty.
    Pledge(u32, Address),
}

// ---------------------------------------------------------------- events

/// Topics: `["opened", id]`.
#[contractevent(topics = ["opened"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpenedEvent {
    #[topic]
    pub id: u32,
    pub requester: Address,
    pub arbiter: Address,
    pub title: String,
    pub agency: String,
    pub deadline: u64,
}

/// Topics: `["pledged", id, backer]`.
#[contractevent(topics = ["pledged"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PledgedEvent {
    #[topic]
    pub id: u32,
    #[topic]
    pub backer: Address,
    pub amount: i128,
    pub backer_total: i128,
    pub total: i128,
}

/// Topics: `["submitted", id]`.
#[contractevent(topics = ["submitted"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SubmittedEvent {
    #[topic]
    pub id: u32,
    pub doc_hash: BytesN<32>,
    pub doc_uri: String,
}

/// Topics: `["delivered", id]`.
#[contractevent(topics = ["delivered"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeliveredEvent {
    #[topic]
    pub id: u32,
    pub requester: Address,
    pub amount: i128,
    pub doc_hash: BytesN<32>,
    pub doc_uri: String,
}

/// Topics: `["rejected", id]`.
#[contractevent(topics = ["rejected"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RejectedEvent {
    #[topic]
    pub id: u32,
    pub arbiter: Address,
}

/// Topics: `["unanswered", id]`. The permanent public record that the
/// agency missed its deadline.
#[contractevent(topics = ["unanswered"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnansweredEvent {
    #[topic]
    pub id: u32,
    pub agency: String,
    pub title: String,
    pub deadline: u64,
    pub marked_at: u64,
    pub total: i128,
}

/// Topics: `["refunded", id, backer]`.
#[contractevent(topics = ["refunded"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefundedEvent {
    #[topic]
    pub id: u32,
    #[topic]
    pub backer: Address,
    pub amount: i128,
}

// ---------------------------------------------------------------- storage helpers

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn load_bounty(env: &Env, id: u32) -> Result<Bounty, Error> {
    let key = DataKey::Bounty(id);
    let bounty: Bounty = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(Error::NotFound)?;
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    Ok(bounty)
}

fn save_bounty(env: &Env, bounty: &Bounty) {
    let key = DataKey::Bounty(bounty.id);
    env.storage().persistent().set(&key, bounty);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn load_pledge(env: &Env, id: u32, backer: &Address) -> i128 {
    let key = DataKey::Pledge(id, backer.clone());
    match env.storage().persistent().get::<_, i128>(&key) {
        Some(v) => {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            v
        }
        None => 0,
    }
}

fn save_pledge(env: &Env, id: u32, backer: &Address, amount: i128) {
    let key = DataKey::Pledge(id, backer.clone());
    env.storage().persistent().set(&key, &amount);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn token_client(env: &Env) -> token::Client<'_> {
    let addr: Address = env.storage().instance().get(&DataKey::Token).unwrap();
    token::Client::new(env, &addr)
}

fn empty_hash(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[0u8; 32])
}

/// Moves an `Open` bounty whose deadline has passed to `Unanswered` and
/// emits the `unanswered` event. Caller must save the bounty.
fn transition_unanswered(env: &Env, bounty: &mut Bounty) {
    bounty.status = Status::Unanswered;
    UnansweredEvent {
        id: bounty.id,
        agency: bounty.agency.clone(),
        title: bounty.title.clone(),
        deadline: bounty.deadline,
        marked_at: env.ledger().timestamp(),
        total: bounty.total,
    }
    .publish(env);
}

// ---------------------------------------------------------------- contract

#[contract]
pub struct SunshineEscrow;

#[contractimpl]
impl SunshineEscrow {
    /// `token` is the asset used for pledges (e.g. the native XLM SAC).
    pub fn __constructor(env: Env, token: Address) {
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Counter, &0u32);
        bump_instance(&env);
    }

    /// The pledge token address.
    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }

    /// Opens a new bounty and returns its id (ids start at 1).
    pub fn open_bounty(
        env: Env,
        requester: Address,
        arbiter: Address,
        title: String,
        agency: String,
        details: String,
        deadline: u64,
    ) -> Result<u32, Error> {
        requester.require_auth();
        let now = env.ledger().timestamp();
        if deadline <= now {
            return Err(Error::InvalidDeadline);
        }
        let id: u32 = env
            .storage()
            .instance()
            .get::<_, u32>(&DataKey::Counter)
            .unwrap_or(0)
            + 1;
        env.storage().instance().set(&DataKey::Counter, &id);
        bump_instance(&env);

        let bounty = Bounty {
            id,
            requester: requester.clone(),
            arbiter: arbiter.clone(),
            title: title.clone(),
            agency: agency.clone(),
            details,
            deadline,
            opened_at: now,
            total: 0,
            backers: 0,
            status: Status::Open,
            doc_hash: empty_hash(&env),
            doc_uri: String::from_str(&env, ""),
            delivered_at: 0,
            refunded: 0,
        };
        save_bounty(&env, &bounty);

        OpenedEvent {
            id,
            requester,
            arbiter,
            title,
            agency,
            deadline,
        }
        .publish(&env);
        Ok(id)
    }

    /// Pledges `amount` of the token into escrow for bounty `id`. Returns the
    /// backer's new pledge total for that bounty.
    pub fn pledge(env: Env, backer: Address, id: u32, amount: i128) -> Result<i128, Error> {
        backer.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut bounty = load_bounty(&env, id)?;
        if bounty.status != Status::Open && bounty.status != Status::Submitted {
            return Err(Error::NotOpen);
        }
        if env.ledger().timestamp() >= bounty.deadline {
            return Err(Error::DeadlinePassed);
        }

        token_client(&env).transfer(&backer, env.current_contract_address(), &amount);

        let prev = load_pledge(&env, id, &backer);
        let new_total = prev + amount;
        save_pledge(&env, id, &backer, new_total);

        if prev == 0 {
            bounty.backers += 1;
        }
        bounty.total += amount;
        save_bounty(&env, &bounty);
        bump_instance(&env);

        PledgedEvent {
            id,
            backer,
            amount,
            backer_total: new_total,
            total: bounty.total,
        }
        .publish(&env);
        Ok(new_total)
    }

    /// Requester posts the SHA-256 of the produced records and where they are
    /// published. Only before the deadline. Can be called again while
    /// `Submitted` to replace the submission.
    pub fn submit_delivery(
        env: Env,
        id: u32,
        doc_hash: BytesN<32>,
        doc_uri: String,
    ) -> Result<(), Error> {
        let mut bounty = load_bounty(&env, id)?;
        bounty.requester.require_auth();
        if bounty.status != Status::Open && bounty.status != Status::Submitted {
            return Err(Error::NotOpen);
        }
        if env.ledger().timestamp() >= bounty.deadline {
            return Err(Error::DeadlinePassed);
        }
        bounty.status = Status::Submitted;
        bounty.doc_hash = doc_hash.clone();
        bounty.doc_uri = doc_uri.clone();
        save_bounty(&env, &bounty);
        bump_instance(&env);

        SubmittedEvent {
            id,
            doc_hash,
            doc_uri,
        }
        .publish(&env);
        Ok(())
    }

    /// Arbiter confirms a submitted delivery: the whole escrow goes to the
    /// requester. Allowed after the deadline as long as the delivery was
    /// submitted before it. Returns the amount paid.
    pub fn confirm_delivery(env: Env, id: u32) -> Result<i128, Error> {
        let mut bounty = load_bounty(&env, id)?;
        bounty.arbiter.require_auth();
        if bounty.status != Status::Submitted {
            return Err(Error::NotSubmitted);
        }
        let amount = bounty.total - bounty.refunded;
        if amount > 0 {
            token_client(&env).transfer(
                &env.current_contract_address(),
                &bounty.requester,
                &amount,
            );
        }
        bounty.status = Status::Delivered;
        bounty.delivered_at = env.ledger().timestamp();
        save_bounty(&env, &bounty);
        bump_instance(&env);

        DeliveredEvent {
            id,
            requester: bounty.requester.clone(),
            amount,
            doc_hash: bounty.doc_hash.clone(),
            doc_uri: bounty.doc_uri.clone(),
        }
        .publish(&env);
        Ok(amount)
    }

    /// Arbiter rejects a submitted delivery: back to `Open`, submission cleared.
    pub fn reject_delivery(env: Env, id: u32) -> Result<(), Error> {
        let mut bounty = load_bounty(&env, id)?;
        bounty.arbiter.require_auth();
        if bounty.status != Status::Submitted {
            return Err(Error::NotSubmitted);
        }
        bounty.status = Status::Open;
        bounty.doc_hash = empty_hash(&env);
        bounty.doc_uri = String::from_str(&env, "");
        save_bounty(&env, &bounty);
        bump_instance(&env);

        RejectedEvent {
            id,
            arbiter: bounty.arbiter.clone(),
        }
        .publish(&env);
        Ok(())
    }

    /// Anyone may call once the deadline has passed on an `Open` bounty.
    /// Records on-chain that the agency did not answer in time.
    pub fn mark_unanswered(env: Env, id: u32) -> Result<(), Error> {
        let mut bounty = load_bounty(&env, id)?;
        match bounty.status {
            Status::Open => {}
            Status::Submitted => return Err(Error::NotOpen),
            Status::Delivered | Status::Unanswered => return Err(Error::AlreadyFinal),
        }
        if env.ledger().timestamp() < bounty.deadline {
            return Err(Error::DeadlineNotPassed);
        }
        transition_unanswered(&env, &mut bounty);
        save_bounty(&env, &bounty);
        bump_instance(&env);
        Ok(())
    }

    /// Returns the backer's pledge on an `Unanswered` bounty. An `Open` bounty
    /// past its deadline is moved to `Unanswered` first. Returns the amount.
    pub fn refund(env: Env, backer: Address, id: u32) -> Result<i128, Error> {
        backer.require_auth();
        let mut bounty = load_bounty(&env, id)?;
        match bounty.status {
            Status::Unanswered => {}
            Status::Open => {
                if env.ledger().timestamp() < bounty.deadline {
                    return Err(Error::DeadlineNotPassed);
                }
                transition_unanswered(&env, &mut bounty);
            }
            Status::Submitted => return Err(Error::NotOpen),
            Status::Delivered => return Err(Error::AlreadyFinal),
        }

        let amount = load_pledge(&env, id, &backer);
        if amount <= 0 {
            return Err(Error::NothingToRefund);
        }
        save_pledge(&env, id, &backer, 0);
        bounty.refunded += amount;
        save_bounty(&env, &bounty);
        bump_instance(&env);

        token_client(&env).transfer(&env.current_contract_address(), &backer, &amount);

        RefundedEvent { id, backer, amount }.publish(&env);
        Ok(amount)
    }

    /// Reads one bounty.
    pub fn get_bounty(env: Env, id: u32) -> Result<Bounty, Error> {
        load_bounty(&env, id)
    }

    /// Number of bounties opened (also the highest id).
    pub fn count(env: Env) -> u32 {
        env.storage()
            .instance()
            .get::<_, u32>(&DataKey::Counter)
            .unwrap_or(0)
    }

    /// Bounties with ids `start..start+limit` that exist. `limit` is capped at 20.
    pub fn list(env: Env, start: u32, limit: u32) -> Vec<Bounty> {
        let limit = limit.min(MAX_PAGE);
        let count = Self::count(env.clone());
        let mut out = Vec::new(&env);
        let end = start.saturating_add(limit);
        let mut id = start.max(1);
        while id < end && id <= count {
            if let Ok(b) = load_bounty(&env, id) {
                out.push_back(b);
            }
            id += 1;
        }
        out
    }

    /// Amount currently pledged (not refunded) by `backer` to bounty `id`.
    pub fn pledge_of(env: Env, id: u32, backer: Address) -> i128 {
        load_pledge(&env, id, &backer)
    }
}

#[cfg(test)]
mod test;
