#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, Events as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, Event, IntoVal, String, Symbol,
};

const START: u64 = 1_700_000_000;
const DAY: u64 = 86_400;
const DEADLINE: u64 = START + 20 * DAY;

struct Setup<'a> {
    env: Env,
    client: SunshineEscrowClient<'a>,
    token: TokenClient<'a>,
    contract: Address,
    requester: Address,
    arbiter: Address,
    alice: Address,
    bob: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);

    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token_addr = sac.address();
    let token = TokenClient::new(&env, &token_addr);
    let token_admin = StellarAssetClient::new(&env, &token_addr);

    let contract = env.register(SunshineEscrow, (token_addr.clone(),));
    let client = SunshineEscrowClient::new(&env, &contract);

    let requester = Address::generate(&env);
    let arbiter = Address::generate(&env);
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    token_admin.mint(&alice, &1_000);
    token_admin.mint(&bob, &1_000);

    Setup {
        env,
        client,
        token,
        contract,
        requester,
        arbiter,
        alice,
        bob,
    }
}

fn open(s: &Setup) -> u32 {
    s.client.open_bounty(
        &s.requester,
        &s.arbiter,
        &String::from_str(&s.env, "Plate reader contracts, 2024-2026"),
        &String::from_str(&s.env, "Port Calder Police Department (fictional)"),
        &String::from_str(
            &s.env,
            "All contracts, invoices and data-sharing agreements.",
        ),
        &DEADLINE,
    )
}

fn hash(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

fn uri(env: &Env) -> String {
    String::from_str(env, "ipfs://bafyrecords")
}

#[test]
fn constructor_stores_token() {
    let s = setup();
    assert_eq!(s.client.token(), s.token.address);
    assert_eq!(s.client.count(), 0);
}

#[test]
fn happy_path() {
    let s = setup();
    let id = open(&s);
    assert_eq!(id, 1);

    let b = s.client.get_bounty(&id);
    assert_eq!(b.status, Status::Open);
    assert_eq!(b.opened_at, START);
    assert_eq!(b.deadline, DEADLINE);
    assert_eq!(b.doc_hash, BytesN::from_array(&s.env, &[0; 32]));
    assert_eq!(b.doc_uri, String::from_str(&s.env, ""));
    assert_eq!(b.delivered_at, 0);

    assert_eq!(s.client.pledge(&s.alice, &id, &300), 300);
    assert_eq!(s.client.pledge(&s.bob, &id, &200), 200);
    assert_eq!(s.client.pledge(&s.alice, &id, &50), 350);
    assert_eq!(s.client.pledge_of(&id, &s.alice), 350);
    assert_eq!(s.client.pledge_of(&id, &s.bob), 200);

    let b = s.client.get_bounty(&id);
    assert_eq!(b.total, 550);
    assert_eq!(b.backers, 2);
    assert_eq!(s.token.balance(&s.contract), 550);
    assert_eq!(s.token.balance(&s.alice), 650);

    s.env.ledger().set_timestamp(START + 5 * DAY);
    s.client
        .submit_delivery(&id, &hash(&s.env, 7), &uri(&s.env));
    let b = s.client.get_bounty(&id);
    assert_eq!(b.status, Status::Submitted);
    assert_eq!(b.doc_hash, hash(&s.env, 7));
    assert_eq!(b.doc_uri, uri(&s.env));

    // Pledging is still allowed while Submitted.
    assert_eq!(s.client.pledge(&s.bob, &id, &10), 210);

    // Arbiter confirms after the deadline: still fine, delivery was on time.
    s.env.ledger().set_timestamp(DEADLINE + DAY);
    let before = s.token.balance(&s.requester);
    let paid = s.client.confirm_delivery(&id);
    assert_eq!(paid, 560);
    assert_eq!(s.token.balance(&s.requester), before + 560);
    assert_eq!(s.token.balance(&s.contract), 0);

    let b = s.client.get_bounty(&id);
    assert_eq!(b.status, Status::Delivered);
    assert_eq!(b.delivered_at, DEADLINE + DAY);

    // Final: nothing else works.
    assert_eq!(
        s.client.try_confirm_delivery(&id),
        Err(Ok(Error::NotSubmitted))
    );
    assert_eq!(
        s.client.try_mark_unanswered(&id),
        Err(Ok(Error::AlreadyFinal))
    );
    assert_eq!(
        s.client.try_refund(&s.alice, &id),
        Err(Ok(Error::AlreadyFinal))
    );
}

#[test]
fn unanswered_path_refunds_everyone() {
    let s = setup();
    let id = open(&s);
    s.client.pledge(&s.alice, &id, &400);
    s.client.pledge(&s.bob, &id, &100);
    assert_eq!(s.token.balance(&s.contract), 500);

    s.env.ledger().set_timestamp(DEADLINE);
    s.client.mark_unanswered(&id);

    // The permanent public record.
    let last = s.env.events().all().events().last().unwrap().clone();
    let expected = UnansweredEvent {
        id,
        agency: String::from_str(&s.env, "Port Calder Police Department (fictional)"),
        title: String::from_str(&s.env, "Plate reader contracts, 2024-2026"),
        deadline: DEADLINE,
        marked_at: DEADLINE,
        total: 500,
    };
    assert_eq!(last, expected.to_xdr(&s.env, &s.contract));

    assert_eq!(s.client.get_bounty(&id).status, Status::Unanswered);
    assert_eq!(
        s.client.try_mark_unanswered(&id),
        Err(Ok(Error::AlreadyFinal))
    );

    assert_eq!(s.client.refund(&s.alice, &id), 400);
    assert_eq!(s.client.refund(&s.bob, &id), 100);
    assert_eq!(s.token.balance(&s.alice), 1_000);
    assert_eq!(s.token.balance(&s.bob), 1_000);
    assert_eq!(s.token.balance(&s.contract), 0);
    assert_eq!(s.client.pledge_of(&id, &s.alice), 0);

    let b = s.client.get_bounty(&id);
    assert_eq!(b.refunded, 500);
    assert_eq!(b.total, 500);

    assert_eq!(
        s.client.try_refund(&s.alice, &id),
        Err(Ok(Error::NothingToRefund))
    );
    // Someone who never pledged.
    let carol = Address::generate(&s.env);
    assert_eq!(
        s.client.try_refund(&carol, &id),
        Err(Ok(Error::NothingToRefund))
    );
    // No pledges after it is final.
    assert_eq!(
        s.client.try_pledge(&s.alice, &id, &1),
        Err(Ok(Error::NotOpen))
    );
}

#[test]
fn refund_auto_marks_unanswered() {
    let s = setup();
    let id = open(&s);
    s.client.pledge(&s.alice, &id, &250);

    // Before the deadline: no refunds.
    assert_eq!(
        s.client.try_refund(&s.alice, &id),
        Err(Ok(Error::DeadlineNotPassed))
    );

    s.env.ledger().set_timestamp(DEADLINE + 1);
    assert_eq!(s.client.get_bounty(&id).status, Status::Open);
    assert_eq!(s.client.refund(&s.alice, &id), 250);
    assert_eq!(s.client.get_bounty(&id).status, Status::Unanswered);
    assert_eq!(s.token.balance(&s.alice), 1_000);
}

#[test]
fn reject_then_resubmit() {
    let s = setup();
    let id = open(&s);
    s.client.pledge(&s.alice, &id, &100);

    s.client
        .submit_delivery(&id, &hash(&s.env, 1), &uri(&s.env));
    // Resubmit while Submitted replaces the submission.
    s.client
        .submit_delivery(&id, &hash(&s.env, 2), &uri(&s.env));
    assert_eq!(s.client.get_bounty(&id).doc_hash, hash(&s.env, 2));

    s.client.reject_delivery(&id);
    let b = s.client.get_bounty(&id);
    assert_eq!(b.status, Status::Open);
    assert_eq!(b.doc_hash, BytesN::from_array(&s.env, &[0; 32]));
    assert_eq!(b.doc_uri, String::from_str(&s.env, ""));
    assert_eq!(
        s.client.try_reject_delivery(&id),
        Err(Ok(Error::NotSubmitted))
    );

    s.client
        .submit_delivery(&id, &hash(&s.env, 3), &uri(&s.env));
    assert_eq!(s.client.get_bounty(&id).status, Status::Submitted);
    assert_eq!(s.client.confirm_delivery(&id), 100);
    assert_eq!(s.token.balance(&s.requester), 100);
}

#[test]
fn submitted_bounty_cannot_be_marked_unanswered() {
    let s = setup();
    let id = open(&s);
    s.client
        .submit_delivery(&id, &hash(&s.env, 1), &uri(&s.env));
    s.env.ledger().set_timestamp(DEADLINE + 1);
    assert_eq!(s.client.try_mark_unanswered(&id), Err(Ok(Error::NotOpen)));
    assert_eq!(s.client.try_refund(&s.alice, &id), Err(Ok(Error::NotOpen)));
    // Rejected after the deadline: now it is Open and past deadline.
    s.client.reject_delivery(&id);
    s.client.mark_unanswered(&id);
    assert_eq!(s.client.get_bounty(&id).status, Status::Unanswered);
}

#[test]
fn confirm_with_no_pledges_pays_zero() {
    let s = setup();
    let id = open(&s);
    s.client
        .submit_delivery(&id, &hash(&s.env, 1), &uri(&s.env));
    assert_eq!(s.client.confirm_delivery(&id), 0);
    assert_eq!(s.client.get_bounty(&id).status, Status::Delivered);
}

#[test]
fn pledge_after_deadline_fails() {
    let s = setup();
    let id = open(&s);
    s.env.ledger().set_timestamp(DEADLINE);
    assert_eq!(
        s.client.try_pledge(&s.alice, &id, &10),
        Err(Ok(Error::DeadlinePassed))
    );
    assert_eq!(s.token.balance(&s.alice), 1_000);
}

#[test]
fn pledge_zero_or_negative_fails() {
    let s = setup();
    let id = open(&s);
    assert_eq!(
        s.client.try_pledge(&s.alice, &id, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.client.try_pledge(&s.alice, &id, &-5),
        Err(Ok(Error::InvalidAmount))
    );
}

#[test]
fn pledge_unknown_bounty_fails() {
    let s = setup();
    assert_eq!(
        s.client.try_pledge(&s.alice, &99, &10),
        Err(Ok(Error::NotFound))
    );
    assert_eq!(s.client.try_get_bounty(&99), Err(Ok(Error::NotFound)));
    assert_eq!(s.client.try_mark_unanswered(&0), Err(Ok(Error::NotFound)));
}

#[test]
fn mark_unanswered_before_deadline_fails() {
    let s = setup();
    let id = open(&s);
    s.env.ledger().set_timestamp(DEADLINE - 1);
    assert_eq!(
        s.client.try_mark_unanswered(&id),
        Err(Ok(Error::DeadlineNotPassed))
    );
}

#[test]
fn confirm_without_submission_fails() {
    let s = setup();
    let id = open(&s);
    s.client.pledge(&s.alice, &id, &10);
    assert_eq!(
        s.client.try_confirm_delivery(&id),
        Err(Ok(Error::NotSubmitted))
    );
}

#[test]
fn submit_after_deadline_fails() {
    let s = setup();
    let id = open(&s);
    s.env.ledger().with_mut(|l| l.timestamp = DEADLINE + 10);
    assert_eq!(
        s.client
            .try_submit_delivery(&id, &hash(&s.env, 1), &uri(&s.env)),
        Err(Ok(Error::DeadlinePassed))
    );
}

#[test]
fn invalid_deadline_fails() {
    let s = setup();
    let r = s.client.try_open_bounty(
        &s.requester,
        &s.arbiter,
        &String::from_str(&s.env, "t"),
        &String::from_str(&s.env, "a"),
        &String::from_str(&s.env, "d"),
        &START,
    );
    assert_eq!(r, Err(Ok(Error::InvalidDeadline)));
    assert_eq!(s.client.count(), 0);
}

#[test]
fn list_and_count() {
    let s = setup();
    assert_eq!(s.client.list(&1, &10).len(), 0);
    for _ in 0..25 {
        open(&s);
    }
    assert_eq!(s.client.count(), 25);

    let page = s.client.list(&1, &5);
    assert_eq!(page.len(), 5);
    assert_eq!(page.get(0).unwrap().id, 1);
    assert_eq!(page.get(4).unwrap().id, 5);

    // Capped at 20.
    let page = s.client.list(&1, &100);
    assert_eq!(page.len(), 20);
    assert_eq!(page.get(19).unwrap().id, 20);

    // Runs past the end.
    let page = s.client.list(&22, &10);
    assert_eq!(page.len(), 4);
    assert_eq!(page.get(3).unwrap().id, 25);

    // Start 0 skips the missing id 0.
    let page = s.client.list(&0, &3);
    assert_eq!(page.len(), 2);
    assert_eq!(page.get(0).unwrap().id, 1);

    assert_eq!(s.client.list(&100, &5).len(), 0);
    assert_eq!(s.client.list(&u32::MAX, &20).len(), 0);
}

#[test]
fn auth_is_recorded_for_each_role() {
    let s = setup();
    let id = open(&s);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.requester);
    match &auths[0].1.function {
        AuthorizedFunction::Contract((addr, func, _)) => {
            assert_eq!(addr, &s.contract);
            assert_eq!(func, &Symbol::new(&s.env, "open_bounty"));
        }
        _ => panic!("unexpected auth"),
    }

    s.client.pledge(&s.alice, &id, &10);
    let auths = s.env.auths();
    assert_eq!(auths[0].0, s.alice);
    match &auths[0].1.function {
        AuthorizedFunction::Contract((addr, func, args)) => {
            assert_eq!(addr, &s.contract);
            assert_eq!(func, &Symbol::new(&s.env, "pledge"));
            let expected: soroban_sdk::Vec<soroban_sdk::Val> =
                (s.alice.clone(), id, 10i128).into_val(&s.env);
            assert_eq!(args, &expected);
        }
        _ => panic!("unexpected auth"),
    }

    s.client
        .submit_delivery(&id, &hash(&s.env, 1), &uri(&s.env));
    assert_eq!(s.env.auths()[0].0, s.requester);

    s.client.confirm_delivery(&id);
    assert_eq!(s.env.auths()[0].0, s.arbiter);
}

#[test]
fn mark_unanswered_needs_no_auth() {
    let s = setup();
    let id = open(&s);
    s.env.ledger().set_timestamp(DEADLINE);
    s.client.mark_unanswered(&id);
    assert_eq!(s.env.auths().len(), 0);
}

#[test]
fn open_without_auth_fails() {
    // No mock_all_auths: the requester's signature is missing.
    let env = Env::default();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let contract = env.register(SunshineEscrow, (sac.address(),));
    let client = SunshineEscrowClient::new(&env, &contract);
    let r = client.try_open_bounty(
        &Address::generate(&env),
        &Address::generate(&env),
        &String::from_str(&env, "t"),
        &String::from_str(&env, "a"),
        &String::from_str(&env, "d"),
        &(env.ledger().timestamp() + 100),
    );
    assert!(r.is_err());
    assert_eq!(client.count(), 0);
}

#[test]
fn confirm_by_non_arbiter_fails() {
    let s = setup();
    let id = open(&s);
    s.client
        .submit_delivery(&id, &hash(&s.env, 1), &uri(&s.env));

    // Drop mock auths: only the requester signs. Arbiter auth is missing.
    s.env.set_auths(&[]);
    let r = s.client.try_confirm_delivery(&id);
    assert!(r.is_err());
    assert_eq!(s.client.get_bounty(&id).status, Status::Submitted);
}

/// Runs the happy and unanswered paths against the committed release wasm in
/// `artifacts/` (the exact bytes deployed to testnet). Skips if it is missing.
#[test]
fn compiled_wasm_smoke() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../artifacts/sunshine_escrow.wasm");
    let Ok(wasm) = std::fs::read(&path) else {
        std::println!("skipping: {} not built", path.display());
        return;
    };

    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = TokenClient::new(&env, &sac.address());
    let token_admin = StellarAssetClient::new(&env, &sac.address());

    let contract = env.register(wasm.as_slice(), (sac.address(),));
    let client = SunshineEscrowClient::new(&env, &contract);
    assert_eq!(client.token(), sac.address());

    let requester = Address::generate(&env);
    let arbiter = Address::generate(&env);
    let alice = Address::generate(&env);
    token_admin.mint(&alice, &1_000);

    let t = String::from_str(&env, "t");
    let id1 = client.open_bounty(&requester, &arbiter, &t, &t, &t, &DEADLINE);
    let id2 = client.open_bounty(&requester, &arbiter, &t, &t, &t, &DEADLINE);
    client.pledge(&alice, &id1, &100);
    client.pledge(&alice, &id2, &40);
    client.submit_delivery(&id1, &hash(&env, 9), &uri(&env));
    assert_eq!(client.confirm_delivery(&id1), 100);
    assert_eq!(token.balance(&requester), 100);

    env.ledger().set_timestamp(DEADLINE);
    client.mark_unanswered(&id2);
    assert_eq!(client.refund(&alice, &id2), 40);
    assert_eq!(token.balance(&alice), 900);
    assert_eq!(
        client.try_refund(&alice, &id2),
        Err(Ok(Error::NothingToRefund))
    );
    assert_eq!(client.list(&1, &20).len(), 2);
    assert_eq!(client.count(), 2);
}
