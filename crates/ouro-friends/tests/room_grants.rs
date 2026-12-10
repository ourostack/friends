//! End-to-end Rust core tests for scoped room grants: fail-closed external default,
//! live owner-authorized elevation, hard structural seals, unapproved 3rd-party joiner
//! invalidation, TTL expiry, revocation, and atomic file persistence.

use ouro_friends::iso::parse_iso_ms;
use ouro_friends::room_grant_store::{
    evaluate_room_scopes_with_store, grant_room_scope, revoke_room_scope,
    revoke_room_scopes_for_room, FileRoomGrantStore, GrantRoomScopeInput, GrantRoomScopeStatus,
    RevokeRoomScopeStatus,
};
use ouro_friends::room_grants::{
    is_grantable_room_scope, is_room_grant_effective, is_sealed_room_scope, room_grants_dir_for,
    RoomGrantStore, RoomParticipantRef, RoomRosterEntry, ScopedRoomGrant,
};
use ouro_friends::store::{FileFriendStore, FriendStore, PutOptions};
use ouro_friends::types::{
    AdmissionState, ExternalId, FriendRecord, IdentityProvider, Kind, TrustLevel, TrustReset,
    TrustResetReason,
};
use ouro_friends::FriendsError;

const ROOM: &str = "group:q1-pilot;+;room-1";
const TENANT: &str = "tenant-contoso";
const PARTNER_TENANT: &str = "tenant-partner";
const NOW_ISO: &str = "2026-12-09T08:00:00.000Z";

fn now_ms() -> i64 {
    parse_iso_ms(NOW_ISO).unwrap()
}

fn seed_friend(
    store: &FileFriendStore,
    id: &str,
    name: &str,
    trust: TrustLevel,
    admission: AdmissionState,
    kind: Kind,
    ext_id: &str,
) -> FriendRecord {
    let mut rec = FriendRecord::new(id, name, NOW_ISO);
    rec.trust_level = trust;
    rec.role = trust.as_str().into();
    rec.admission_state = admission;
    rec.kind = kind;
    rec.external_ids.push(ExternalId {
        provider: IdentityProvider::Aad,
        external_id: ext_id.into(),
        tenant_id: Some(TENANT.into()),
        linked_at: NOW_ISO.into(),
    });
    store.put(id, &rec, PutOptions::default()).unwrap();
    rec
}

fn ari_entry() -> RoomRosterEntry {
    RoomRosterEntry {
        provider: "aad".into(),
        external_id: "entra-ari".into(),
        tenant_id: Some(TENANT.into()),
        participant_type: Some("internal".into()),
        authenticated: Some(true),
        identity_source: Some("platform_verified".into()),
    }
}

fn jordan_entry() -> RoomRosterEntry {
    RoomRosterEntry {
        provider: "aad".into(),
        external_id: "entra-jordan".into(),
        tenant_id: Some(PARTNER_TENANT.into()),
        participant_type: Some("external_guest".into()),
        authenticated: Some(true),
        identity_source: Some("platform_verified".into()),
    }
}

fn alex_entry() -> RoomRosterEntry {
    RoomRosterEntry {
        provider: "aad".into(),
        external_id: "entra-alex".into(),
        tenant_id: Some("tenant-other".into()),
        participant_type: Some("external_guest".into()),
        authenticated: Some(true),
        identity_source: Some("platform_verified".into()),
    }
}

fn jordan_ref() -> RoomParticipantRef {
    RoomParticipantRef {
        provider: IdentityProvider::Aad,
        external_id: "entra-jordan".into(),
        tenant_id: Some(PARTNER_TENANT.into()),
    }
}

#[test]
fn full_lifecycle_default_fail_closed_owner_grant_third_party_drop_ttl_and_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let friends = FileFriendStore::new(dir.path()).unwrap();
    let room_grants = FileRoomGrantStore::new(room_grants_dir_for(dir.path())).unwrap();

    let ari = seed_friend(
        &friends,
        "owner-ari",
        "Ari",
        TrustLevel::Family,
        AdmissionState::Active,
        Kind::Human,
        "entra-ari",
    );

    // 1. Default fail-closed when external Jordan joins.
    let initial = evaluate_room_scopes_with_store(
        &friends,
        &room_grants,
        ROOM,
        Some(vec![ari_entry(), jordan_entry()]),
        Some(TENANT.into()),
        Some(true),
        vec![
            "q1-pilot".into(),
            "internal-roadmap".into(),
            "private_1on1".into(),
        ],
        now_ms(),
    )
    .unwrap();
    assert!(initial.fail_closed);
    assert!(initial.active_scopes.is_empty());
    assert_eq!(initial.reason, "no_active_grants");
    assert!(!initial.scope_decisions["q1-pilot"].allowed);
    assert_eq!(
        initial.scope_decisions["private_1on1"].reason,
        "scope_sealed"
    );

    // 2. Owner live grants "q1-pilot" for Jordan with 1-hour TTL.
    let granted = grant_room_scope(
        &friends,
        &room_grants,
        GrantRoomScopeInput {
            room_id: ROOM.into(),
            scopes: vec!["Q1-Pilot".into()],
            granted_by: ari.id.clone(),
            approved_participants: vec![jordan_ref()],
            expires_at: None,
            ttl_seconds: Some(3600),
            reason: Some("Jordan under NDA for Q1 pilot".into()),
        },
        now_ms(),
    )
    .unwrap();
    assert!(granted.ok);
    assert_eq!(granted.status, GrantRoomScopeStatus::Granted);
    let grant = granted.grant.unwrap();
    assert_eq!(grant.scopes, vec!["q1-pilot"]);
    assert_eq!(
        grant.expires_at.as_deref(),
        Some("2026-12-09T09:00:00.000Z")
    );

    // "q1-pilot" allowed; "internal-roadmap" & "private_1on1" & mutating tools strictly denied.
    let elevated = evaluate_room_scopes_with_store(
        &friends,
        &room_grants,
        ROOM,
        Some(vec![ari_entry(), jordan_entry()]),
        Some(TENANT.into()),
        Some(true),
        vec![
            "q1-pilot".into(),
            "internal-roadmap".into(),
            "private_1on1".into(),
            "friends_set_trust".into(),
            "tools.internal_write".into(),
        ],
        now_ms() + 60_000,
    )
    .unwrap();
    assert!(!elevated.fail_closed);
    assert_eq!(elevated.active_scopes, vec!["q1-pilot"]);
    assert!(elevated.scope_decisions["q1-pilot"].allowed);
    assert!(!elevated.scope_decisions["internal-roadmap"].allowed);
    assert_eq!(
        elevated.scope_decisions["internal-roadmap"].reason,
        "scope_not_granted"
    );
    assert!(!elevated.scope_decisions["private_1on1"].allowed);
    assert_eq!(
        elevated.scope_decisions["private_1on1"].reason,
        "scope_sealed"
    );
    assert_eq!(
        elevated.scope_decisions["friends_set_trust"].reason,
        "scope_sealed"
    );
    assert_eq!(
        elevated.scope_decisions["tools.internal_write"].reason,
        "scope_sealed"
    );
    assert!(elevated.sealed_invariants.private_memory_sealed);
    assert!(elevated.sealed_invariants.global_internal_sealed);
    assert!(elevated.sealed_invariants.mutating_tools_sealed);

    // 3. Second unapproved external Alex joins mid-conversation -> immediate fail-closed drop!
    let leaked = evaluate_room_scopes_with_store(
        &friends,
        &room_grants,
        ROOM,
        Some(vec![ari_entry(), jordan_entry(), alex_entry()]),
        Some(TENANT.into()),
        Some(true),
        vec!["q1-pilot".into()],
        now_ms() + 120_000,
    )
    .unwrap();
    assert!(leaked.fail_closed);
    assert!(leaked.active_scopes.is_empty());
    assert_eq!(leaked.reason, "unapproved_external_present");
    assert_eq!(leaked.unapproved_external_participants.len(), 1);
    assert_eq!(
        leaked.unapproved_external_participants[0].external_id,
        "entra-alex"
    );
    assert!(!leaked.scope_decisions["q1-pilot"].allowed);
    assert_eq!(
        leaked.scope_decisions["q1-pilot"].reason,
        "unapproved_external_present"
    );

    // 4. TTL expiry immediately reverts to fail-closed even with only [Ari, Jordan].
    let expired = evaluate_room_scopes_with_store(
        &friends,
        &room_grants,
        ROOM,
        Some(vec![ari_entry(), jordan_entry()]),
        Some(TENANT.into()),
        Some(true),
        vec!["q1-pilot".into()],
        now_ms() + 3_600_000,
    )
    .unwrap();
    assert!(expired.fail_closed);
    assert!(expired.active_scopes.is_empty());
    assert_eq!(expired.reason, "no_active_grants");

    // 5. Revoke before expiry immediately seals back to default and preserves tombstone.
    let revoked = revoke_room_scope(&room_grants, &grant.id, now_ms() + 180_000).unwrap();
    assert!(revoked.ok);
    assert_eq!(revoked.status, RevokeRoomScopeStatus::Revoked);
    assert_eq!(revoked.revoked_count, 1);

    let after_revoke = evaluate_room_scopes_with_store(
        &friends,
        &room_grants,
        ROOM,
        Some(vec![ari_entry(), jordan_entry()]),
        Some(TENANT.into()),
        Some(true),
        vec!["q1-pilot".into()],
        now_ms() + 200_000,
    )
    .unwrap();
    assert!(after_revoke.fail_closed);
    assert!(after_revoke.active_scopes.is_empty());

    // Double revoke is an idempotent noop.
    let noop = revoke_room_scope(&room_grants, &grant.id, now_ms() + 210_000).unwrap();
    assert!(noop.ok);
    assert_eq!(noop.status, RevokeRoomScopeStatus::Noop);
}

#[test]
fn non_owners_agents_unverified_and_sealed_scopes_are_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let friends = FileFriendStore::new(dir.path()).unwrap();
    let room_grants = FileRoomGrantStore::new(room_grants_dir_for(dir.path())).unwrap();

    let ari = seed_friend(
        &friends,
        "owner-ari",
        "Ari",
        TrustLevel::Family,
        AdmissionState::Active,
        Kind::Human,
        "entra-ari",
    );
    let sam = seed_friend(
        &friends,
        "friend-sam",
        "Sam",
        TrustLevel::Friend,
        AdmissionState::Active,
        Kind::Human,
        "entra-sam",
    );
    let bot = seed_friend(
        &friends,
        "agent-family",
        "Bot",
        TrustLevel::Family,
        AdmissionState::Active,
        Kind::Agent,
        "entra-bot",
    );
    let unverified = seed_friend(
        &friends,
        "unverified-family",
        "Unverified",
        TrustLevel::Family,
        AdmissionState::Unverified,
        Kind::Human,
        "entra-unv",
    );
    let mut reset_owner = seed_friend(
        &friends,
        "reset-family",
        "ResetOwner",
        TrustLevel::Family,
        AdmissionState::Active,
        Kind::Human,
        "entra-reset",
    );
    reset_owner.trust_reset = Some(TrustReset {
        at: NOW_ISO.into(),
        reason: TrustResetReason::DidChanged,
        previous_did: None,
        previous_trust: TrustLevel::Family,
    });
    friends
        .put(&reset_owner.id, &reset_owner, PutOptions::default())
        .unwrap();

    // Non-owners, agents, unverified, pending trustReset, and unknown IDs are all rejected.
    for actor in [
        &sam.id,
        &bot.id,
        &unverified.id,
        &reset_owner.id,
        &"ghost".to_string(),
    ] {
        let res = grant_room_scope(
            &friends,
            &room_grants,
            GrantRoomScopeInput {
                room_id: ROOM.into(),
                scopes: vec!["q1-pilot".into()],
                granted_by: actor.clone(),
                approved_participants: vec![jordan_ref()],
                expires_at: None,
                ttl_seconds: None,
                reason: None,
            },
            now_ms(),
        )
        .unwrap();
        assert!(!res.ok, "expected unauthorized for {actor}");
        assert_eq!(res.status, GrantRoomScopeStatus::Unauthorized);
    }

    // Even verified owner cannot grant sealed scopes.
    for sealed in [
        "private_1on1",
        "private:notes",
        "owner_memory",
        "*",
        "q1-*",
        "all",
        "global",
        "tools.internal_write",
        "memory.owner_read",
        "friends_set_trust",
        "file_write",
    ] {
        assert!(is_sealed_room_scope(sealed), "{sealed}");
        assert!(!is_grantable_room_scope(sealed), "{sealed}");
        let res = grant_room_scope(
            &friends,
            &room_grants,
            GrantRoomScopeInput {
                room_id: ROOM.into(),
                scopes: vec![sealed.into()],
                granted_by: ari.id.clone(),
                approved_participants: vec![jordan_ref()],
                expires_at: None,
                ttl_seconds: None,
                reason: None,
            },
            now_ms(),
        )
        .unwrap();
        assert!(!res.ok, "expected forbidden_scope for {sealed}");
        assert_eq!(res.status, GrantRoomScopeStatus::ForbiddenScope);
    }

    // Nothing was persisted.
    assert!(room_grants.list_all().unwrap().is_empty());
}

#[test]
fn file_store_rejects_traversal_and_tampered_files_and_supports_room_close_seal() {
    let dir = tempfile::tempdir().unwrap();
    let friends = FileFriendStore::new(dir.path()).unwrap();
    let store_dir = room_grants_dir_for(dir.path());
    let room_grants = FileRoomGrantStore::new(&store_dir).unwrap();

    let ari = seed_friend(
        &friends,
        "owner-ari",
        "Ari",
        TrustLevel::Family,
        AdmissionState::Active,
        Kind::Human,
        "entra-ari",
    );

    // Path traversal rejected on get/put/delete.
    let sample = ScopedRoomGrant {
        id: "../escape".into(),
        room_id: ROOM.into(),
        scopes: vec!["q1-pilot".into()],
        approved_participants: vec![],
        granted_by: ari.id.clone(),
        granted_at: NOW_ISO.into(),
        expires_at: None,
        revoked_at: None,
        reason: None,
    };
    assert!(matches!(
        room_grants.put("../escape", &sample),
        Err(FriendsError::InvalidId(_))
    ));
    assert!(room_grants.get("../escape").unwrap().is_none());
    assert!(matches!(
        room_grants.delete("../escape"),
        Err(FriendsError::InvalidId(_))
    ));

    // Tampered file injecting private_1on1 on disk reads as None (zero consent).
    std::fs::write(
        store_dir.join("tampered.json"),
        r#"{"id":"tampered","roomId":"group:q1-pilot;+;room-1","scopes":["q1-pilot","private_1on1"],"approvedParticipants":[],"grantedBy":"owner-ari","grantedAt":"2026-12-09T08:00:00.000Z"}"#,
    )
    .unwrap();
    assert!(room_grants.get("tampered").unwrap().is_none());

    // Mint two grants in ROOM, then revoke entire room (session close).
    let g1 = grant_room_scope(
        &friends,
        &room_grants,
        GrantRoomScopeInput {
            room_id: ROOM.into(),
            scopes: vec!["q1-pilot".into()],
            granted_by: ari.id.clone(),
            approved_participants: vec![jordan_ref()],
            expires_at: Some("2026-12-10T00:00:00.000Z".into()),
            ttl_seconds: None,
            reason: None,
        },
        now_ms(),
    )
    .unwrap()
    .grant
    .unwrap();
    assert!(is_room_grant_effective(&g1, now_ms()));

    let sealed = revoke_room_scopes_for_room(&room_grants, ROOM, now_ms() + 5000).unwrap();
    assert!(sealed.ok);
    assert_eq!(sealed.status, RevokeRoomScopeStatus::Revoked);
    assert_eq!(sealed.revoked_count, 1);
    assert!(!is_room_grant_effective(
        &room_grants.get(&g1.id).unwrap().unwrap(),
        now_ms() + 5000
    ));

    // Revoking again is a clean noop.
    let again = revoke_room_scopes_for_room(&room_grants, ROOM, now_ms() + 6000).unwrap();
    assert!(again.ok);
    assert_eq!(again.status, RevokeRoomScopeStatus::Noop);
}
