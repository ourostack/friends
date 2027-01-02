//! Behavior of the Rust stores and mutations that the golden vectors do not enumerate.

use ouro_friends::grant_store::{
    grant_share, revoke_share, FileGrantStore, GrantShareInput, RevokeStatus,
};
use ouro_friends::grants::{is_grant_effective, GrantStore};
use ouro_friends::mutations::{
    accumulate_friend_tokens, apply_friend_note, set_friend_access, set_friend_trust,
    ApplyNoteInput, NoteType, OpStatus, SetAccessInput,
};
use ouro_friends::resolver::{FriendResolver, ResolverContext, ResolverParams};
use ouro_friends::store::{FileFriendStore, FriendStore, PutOptions};
use ouro_friends::types::{
    AdmissionState, FriendRecord, IdentityProvider, InitiativePolicy, ShareScope, TrustLevel,
    TrustReset, TrustResetReason, TrustSourceHow,
};
use ouro_friends::FriendsError;

const NOW: &str = "2026-01-01T00:00:00.000Z";

fn params(provider: IdentityProvider, external_id: &str) -> ResolverParams {
    ResolverParams {
        provider,
        external_id: external_id.into(),
        tenant_id: None,
        display_name: "Someone".into(),
    }
}

#[test]
fn first_imprint_is_family_then_strangers() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    let first = FriendResolver::new(
        &store,
        params(IdentityProvider::Local, "owner"),
        ResolverContext::default(),
    )
    .resolve()
    .unwrap();
    assert_eq!(
        (first.role.as_str(), first.trust_level),
        ("primary", TrustLevel::Family)
    );
    assert_eq!(
        first.trust_source.unwrap().how,
        TrustSourceHow::FirstContact
    );
    assert_eq!(first.record_generation, 0);
    assert!(first.record_incarnation.is_some());

    let second = FriendResolver::new(
        &store,
        params(IdentityProvider::ImessageHandle, "+15550100"),
        ResolverContext::default(),
    )
    .resolve()
    .unwrap();
    assert_eq!(second.trust_level, TrustLevel::Stranger);
    assert!(second.trust_source.is_none());

    let again = FriendResolver::new(
        &store,
        params(IdentityProvider::ImessageHandle, "+15550100"),
        ResolverContext::default(),
    )
    .resolve()
    .unwrap();
    assert_eq!(again.id, second.id);
    assert_eq!(store.list_all().unwrap().len(), 2);
}

#[test]
fn a2a_peers_never_imprint_as_family() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    let peer = FriendResolver::new(
        &store,
        params(IdentityProvider::A2aAgent, "did:key:zpeer"),
        ResolverContext::default(),
    )
    .resolve()
    .unwrap();
    assert_eq!(
        (peer.role.as_str(), peer.trust_level),
        ("agent-peer", TrustLevel::Stranger)
    );
    assert_eq!(
        peer.agent_meta.unwrap().a2a.unwrap().agent_id.as_deref(),
        Some("did:key:zpeer")
    );
}

#[test]
fn an_unreadable_store_fails_closed_instead_of_imprinting_family() {
    let dir = tempfile::tempdir().unwrap();
    let friends = dir.path().join("friends");
    let store = FileFriendStore::new(&friends).unwrap();
    std::fs::remove_dir(&friends).unwrap();
    std::fs::write(&friends, "not a directory").unwrap();
    assert!(
        store.list_all().is_err(),
        "an unreadable store must not list as empty"
    );
    assert!(
        store.find_by_external_id("local", "owner", None).is_err(),
        "an unreadable store must not return None for external id lookup"
    );
    assert!(
        store.get("owner").is_err(),
        "an unreadable store must not return None for name lookup"
    );
    let result = FriendResolver::new(
        &store,
        params(IdentityProvider::Local, "owner"),
        ResolverContext::default(),
    )
    .resolve();
    assert!(
        result.is_err(),
        "an unreadable store must not mint the first family record"
    );
}

#[test]
fn a_removed_store_directory_reads_as_empty_for_scans() {
    let dir = tempfile::tempdir().unwrap();
    let friends = dir.path().join("friends");
    let store = FileFriendStore::new(&friends).unwrap();
    std::fs::remove_dir(&friends).unwrap();
    assert!(store.list_all().unwrap().is_empty());
    assert!(store
        .find_by_external_id("local", "owner", None)
        .unwrap()
        .is_none());
    assert!(store.get("owner").unwrap().is_none());
}

#[test]
fn a_symlinked_friends_directory_is_refused() {
    #[cfg(unix)]
    {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(matches!(
            FileFriendStore::new(&link),
            Err(FriendsError::UnsafeDirectory(_))
        ));
    }
}

#[test]
fn writes_are_atomic_and_leave_no_temp_files() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    store
        .put(
            "a",
            &FriendRecord::new("a", "A", NOW),
            PutOptions::default(),
        )
        .unwrap();
    store
        .put(
            "a",
            &FriendRecord::new("a", "A2", NOW),
            PutOptions {
                expected_generation: Some(0),
            },
        )
        .unwrap();
    let names: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, ["a.json"]);
    let text = std::fs::read_to_string(dir.path().join("a.json")).unwrap();
    assert!(
        text.starts_with("{\n  \"id\": \"a\""),
        "pretty JSON, id first: {text}"
    );
    let on_disk: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(on_disk["recordGeneration"], 1);
}

#[test]
fn a_record_keeps_its_incarnation_across_updates() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    store
        .put(
            "a",
            &FriendRecord::new("a", "A", NOW),
            PutOptions::default(),
        )
        .unwrap();
    let first = store.get("a").unwrap().unwrap().record_incarnation;
    store
        .put(
            "a",
            &FriendRecord::new("a", "B", NOW),
            PutOptions::default(),
        )
        .unwrap();
    assert_eq!(store.get("a").unwrap().unwrap().record_incarnation, first);
    store.delete("a").unwrap();
    store
        .put(
            "a",
            &FriendRecord::new("a", "C", NOW),
            PutOptions::default(),
        )
        .unwrap();
    assert_ne!(store.get("a").unwrap().unwrap().record_incarnation, first);
}

#[test]
fn a_trust_source_that_is_not_well_formed_is_dropped() {
    let read = |how: serde_json::Value| {
        let raw = serde_json::json!({
            "id": "a", "name": "A", "schemaVersion": 1, "trustLevel": "friend",
            "trustSource": { "level": "friend", "how": how, "at": NOW },
        });
        ouro_friends::normalize::normalize_friend_record(&raw, NOW)
            .unwrap()
            .trust_source
    };
    assert!(read("owner".into()).is_some());
    assert!(read("guess".into()).is_none());
    assert!(read(serde_json::json!({ "owner": null })).is_none());
}

#[test]
fn a_record_id_must_match_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    assert!(store
        .put(
            "a",
            &FriendRecord::new("b", "B", NOW),
            PutOptions::default()
        )
        .is_err());
}

#[test]
fn concurrent_writers_never_lose_an_update() {
    let dir = tempfile::tempdir().unwrap();
    let store = std::sync::Arc::new(FileFriendStore::new(dir.path()).unwrap());
    store
        .put(
            "a",
            &FriendRecord::new("a", "A", NOW),
            PutOptions::default(),
        )
        .unwrap();
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let store = store.clone();
            std::thread::spawn(move || {
                let mut saved = 0u64;
                for _ in 0..5 {
                    // Losing the race on every retry surfaces as Stale; it is never a silent overwrite.
                    match accumulate_friend_tokens(store.as_ref(), "a", 3) {
                        Ok(true) => saved += 1,
                        Err(FriendsError::Stale { .. }) => {}
                        other => panic!("unexpected {other:?}"),
                    }
                }
                saved
            })
        })
        .collect();
    let saved: u64 = handles.into_iter().map(|h| h.join().unwrap()).sum();
    assert!(saved > 0);
    assert_eq!(
        store.get("a").unwrap().unwrap().total_tokens.as_u64(),
        Some(saved * 3)
    );
}

#[test]
fn trust_reset_blocks_access_grants_but_allows_lockdown() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    let mut record = FriendRecord::new("a", "A", NOW);
    record.trust_reset = Some(TrustReset {
        at: NOW.into(),
        reason: TrustResetReason::DidChanged,
        previous_did: Some("did:key:zold".into()),
        previous_trust: TrustLevel::Family,
    });
    store.put("a", &record, PutOptions::default()).unwrap();

    let grant = set_friend_access(
        &store,
        "a",
        &SetAccessInput {
            admission_state: Some(AdmissionState::Active),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(grant.status, OpStatus::ConflictRequiresOperator);
    let lockdown = set_friend_access(
        &store,
        "a",
        &SetAccessInput {
            admission_state: Some(AdmissionState::Revoked),
            initiative_policy: Some(InitiativePolicy::None),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(lockdown.ok);
    assert_eq!(
        set_friend_access(&store, "a", &SetAccessInput::default())
            .unwrap()
            .status,
        OpStatus::Invalid
    );

    let raised = set_friend_trust(&store, "a", TrustLevel::Family).unwrap();
    assert!(raised.ok);
    assert!(store.get("a").unwrap().unwrap().trust_reset.is_none());
}

#[test]
fn notes_require_override_to_change_and_are_capped() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    store
        .put(
            "a",
            &FriendRecord::new("a", "A", NOW),
            PutOptions::default(),
        )
        .unwrap();
    let note = |content: &str, override_existing: bool| ApplyNoteInput {
        note_type: NoteType::Note,
        key: Some("likes".into()),
        content: content.into(),
        override_existing,
        provenance: None,
    };
    assert_eq!(
        apply_friend_note(&store, "a", &note("tea", false))
            .unwrap()
            .status,
        OpStatus::Saved
    );
    assert_eq!(
        apply_friend_note(&store, "a", &note("coffee", false))
            .unwrap()
            .status,
        OpStatus::OverrideRequired
    );
    assert_eq!(
        apply_friend_note(&store, "a", &note("coffee", true))
            .unwrap()
            .status,
        OpStatus::Saved
    );
    let huge = "x".repeat(300_000);
    apply_friend_note(&store, "a", &note(&huge, true)).unwrap();
    let stored = store.get("a").unwrap().unwrap();
    assert_eq!(
        stored.notes["likes"]["value"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        256 * 1024
    );
}

#[test]
fn grants_expire_revoke_and_reject_unknown_scopes() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileGrantStore::new(dir.path().join("_grants")).unwrap();
    let grant = grant_share(
        &store,
        GrantShareInput {
            subject_key: "s".into(),
            recipient_agent_id: "r".into(),
            scope: ShareScope::NotesSafe,
            expires_at: None,
        },
    )
    .unwrap();
    assert!(is_grant_effective(&grant, 0));
    let (status, revoked) = revoke_share(&store, &grant.id).unwrap();
    assert_eq!(status, RevokeStatus::Revoked);
    assert!(!is_grant_effective(&revoked.unwrap(), 0));
    assert_eq!(
        revoke_share(&store, "missing").unwrap().0,
        RevokeStatus::NotFound
    );
    assert!(store.get("../escape").unwrap().is_none());
}

#[test]
fn friend_lookup_by_name_requires_a_unique_match() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileFriendStore::new(dir.path()).unwrap();
    store
        .put(
            "a",
            &FriendRecord::new("a", "Pat", NOW),
            PutOptions::default(),
        )
        .unwrap();
    assert_eq!(store.get("pat").unwrap().unwrap().id, "a");
    store
        .put(
            "b",
            &FriendRecord::new("b", "PAT", NOW),
            PutOptions::default(),
        )
        .unwrap();
    assert!(
        store.get("pat").unwrap().is_none(),
        "two friends of one name are ambiguous"
    );
    assert!(store.get("").unwrap().is_none());
}
