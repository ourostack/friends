//! Scoped room grants: fail-closed external default + live, owner-authorized read-only
//! project scopes for rooms and meetings.
//!
//! Hard structural invariants enforced in both pure evaluation (reused by WASM) and
//! store-backed mutations:
//! 1. Only explicitly named, non-sealed project scopes (e.g. `q1-pilot`) can ever be
//!    granted or unlocked — never `private_1on1`, wildcards, global internal notes, or
//!    mutating control-plane / personal tools.
//! 2. Any unapproved external, cross-tenant, unauthenticated, anonymous, voiceprint-only,
//!    or peer-agent participant in the room immediately drops active room scopes back to
//!    fail-closed (`[]`) so context never leaks transitively to a third party.
//! 3. Revocation (`revoked_at`) or TTL expiry (`expires_at <= now`) immediately seals the
//!    grant back to default.

use crate::error::Result;
use crate::iso::{is_iso_date, parse_iso_ms};
use crate::types::{AdmissionState, FriendRecord, IdentityProvider, Kind, TrustLevel};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// Maximum allowed TTL for a scoped room grant (365 days in seconds).
pub const MAX_ROOM_GRANT_TTL_SECONDS: i64 = 365 * 24 * 60 * 60;

/// Maximum length of a normalized room scope identifier.
pub const MAX_ROOM_SCOPE_LEN: usize = 64;

const SEALED_EXACT_SCOPES: &[&str] = &[
    "*",
    "all",
    "any",
    "wildcard",
    "global",
    "global_internal",
    "internal_all",
    "internal_global",
    "private",
    "private_1on1",
    "private_notes",
    "personal",
    "personal_notes",
    "owner",
    "owner_memory",
    "owner_notes",
    "mutating",
    "file_write",
    "file_writes",
    "set_trust",
    "set_access",
    "connect_to",
    "grant_share",
    "revoke_share",
    "grant_room_scope",
    "revoke_room_scope",
    "__proto__",
    "constructor",
    "prototype",
];

const SEALED_SCOPE_PREFIXES: &[&str] = &[
    "private_",
    "private:",
    "private.",
    "private/",
    "personal_",
    "personal:",
    "personal.",
    "owner_",
    "owner:",
    "owner.",
    "global_",
    "global:",
    "global.",
    "memory.",
    "memory:",
    "tools.",
    "tools:",
    "friends_",
    "friends:",
    "admin",
    "system",
    "root",
];

/// Whether a scope string names a structurally sealed domain (`private_1on1`,
/// wildcards, global internal context, memory/tool capabilities, or control-plane
/// mutations) that a scoped room grant can NEVER unlock.
pub fn is_sealed_room_scope(scope: &str) -> bool {
    let lower = scope.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    if lower.contains('*') {
        return true;
    }
    if SEALED_EXACT_SCOPES.contains(&lower.as_str()) {
        return true;
    }
    SEALED_SCOPE_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

fn is_valid_scope_syntax(lower: &str) -> bool {
    if lower.is_empty() || lower.len() > MAX_ROOM_SCOPE_LEN || lower.contains("..") {
        return false;
    }
    let bytes = lower.as_bytes();
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes.iter().all(|b| {
        b.is_ascii_lowercase()
            || b.is_ascii_digit()
            || matches!(b, b'.' | b'_' | b':' | b'/' | b'-')
    })
}

/// Normalize a candidate room scope to canonical lowercase, returning `None` if it is
/// structurally sealed or syntactically invalid.
pub fn normalize_room_scope(scope: &str) -> Option<String> {
    let lower = scope.trim().to_ascii_lowercase();
    if is_sealed_room_scope(&lower) || !is_valid_scope_syntax(&lower) {
        return None;
    }
    Some(lower)
}

/// Whether a scope string is valid and permitted for a scoped room grant.
pub fn is_grantable_room_scope(scope: &str) -> bool {
    normalize_room_scope(scope).is_some()
}

/// Whether `friend` is an active, human `family` owner with no pending DID trust reset,
/// authorized to mint or revoke scoped room grants.
pub fn is_verified_room_grant_owner(friend: &FriendRecord) -> bool {
    friend.kind == Kind::Human
        && friend.trust_level == TrustLevel::Family
        && friend.admission_state == AdmissionState::Active
        && friend.trust_reset.is_none()
}

/// Platform-verified identity of an external participant approved under a room grant.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomParticipantRef {
    pub provider: IdentityProvider,
    pub external_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
}

impl RoomParticipantRef {
    pub fn normalized(&self) -> Option<RoomParticipantRef> {
        if self.provider == IdentityProvider::A2aAgent {
            return None;
        }
        let external_id = self.external_id.trim();
        if external_id.is_empty() {
            return None;
        }
        let tenant_id = self
            .tenant_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        Some(RoomParticipantRef {
            provider: self.provider,
            external_id: external_id.to_string(),
            tenant_id,
        })
    }
}

/// An owner-authorized, auditable, revocable scoped room grant.
///
/// `expires_at` and `revoked_at` stay strings so damaged on-disk values remain visible to
/// `is_room_grant_effective`, which fails closed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedRoomGrant {
    pub id: String,
    pub room_id: String,
    pub scopes: Vec<String>,
    #[serde(default)]
    pub approved_participants: Vec<RoomParticipantRef>,
    pub granted_by: String,
    pub granted_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Whether a scoped room grant is structurally valid and currently active at `now_ms`.
///
/// Fails closed if revoked, expired, carrying a malformed expiry, missing room/owner,
/// empty scopes, any sealed/invalid scope, or any invalid/agent approved participant.
pub fn is_room_grant_effective(grant: &ScopedRoomGrant, now_ms: i64) -> bool {
    if grant.revoked_at.is_some() {
        return false;
    }
    if grant.room_id.trim().is_empty() || grant.granted_by.trim().is_empty() {
        return false;
    }
    if grant.scopes.is_empty() || !grant.scopes.iter().all(|s| is_grantable_room_scope(s)) {
        return false;
    }
    if !grant
        .approved_participants
        .iter()
        .all(|p| p.normalized().is_some())
    {
        return false;
    }
    match &grant.expires_at {
        Some(expires) => is_iso_date(expires) && parse_iso_ms(expires).is_some_and(|e| e > now_ms),
        None => true,
    }
}

/// One live room roster participant passed into pure room-scope evaluation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomRosterEntry {
    pub provider: String,
    pub external_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub participant_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authenticated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_source: Option<String>,
}

/// Why a participant failed approval during room-scope evaluation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnapprovedRoomParticipant {
    pub provider: String,
    pub external_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    pub participant_type: String,
    pub reason: String,
}

/// Hard invariants that always hold for scoped room grants.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomScopeSealedInvariants {
    pub private_memory_sealed: bool,
    pub global_internal_sealed: bool,
    pub mutating_tools_sealed: bool,
}

impl Default for RoomScopeSealedInvariants {
    fn default() -> Self {
        Self {
            private_memory_sealed: true,
            global_internal_sealed: true,
            mutating_tools_sealed: true,
        }
    }
}

/// Per-scope allow/deny outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeDecision {
    pub allowed: bool,
    pub reason: String,
}

/// Input to pure `evaluate_room_scopes` (mirrors the WASM JSON contract).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateRoomScopesInput {
    pub room_id: String,
    pub grants: Vec<ScopedRoomGrant>,
    #[serde(default)]
    pub roster: Option<Vec<RoomRosterEntry>>,
    #[serde(default)]
    pub home_tenant_id: Option<String>,
    #[serde(default)]
    pub roster_verified: Option<bool>,
    #[serde(default)]
    pub requested_scopes: Vec<String>,
    pub now_ms: i64,
}

/// Pure result of evaluating effective room scopes for a room and live roster.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomScopeEvaluation {
    pub room_id: String,
    pub active_scopes: Vec<String>,
    pub fail_closed: bool,
    pub reason: String,
    pub unapproved_external_participants: Vec<UnapprovedRoomParticipant>,
    pub scope_decisions: BTreeMap<String, ScopeDecision>,
    pub sealed_invariants: RoomScopeSealedInvariants,
}

fn normalize_optional(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

enum ClassifiedParticipant {
    Internal,
    External(RoomParticipantRef, String),
    NonGrantable(UnapprovedRoomParticipant),
}

fn classify_participant(
    entry: &RoomRosterEntry,
    home_tenant_id: Option<&str>,
) -> ClassifiedParticipant {
    let external_id = entry.external_id.trim().to_string();
    let tenant_id = normalize_optional(entry.tenant_id.as_deref());
    let participant_type = entry
        .participant_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_string();

    let non_grantable = |reason: &str| {
        ClassifiedParticipant::NonGrantable(UnapprovedRoomParticipant {
            provider: entry.provider.clone(),
            external_id: external_id.clone(),
            tenant_id: tenant_id.clone(),
            participant_type: participant_type.clone(),
            reason: reason.to_string(),
        })
    };

    let Ok(provider) = entry.provider.parse::<IdentityProvider>() else {
        return non_grantable("invalid_identity");
    };
    if external_id.is_empty() {
        return non_grantable("invalid_identity");
    }
    if entry.authenticated == Some(false)
        || entry
            .identity_source
            .as_deref()
            .is_some_and(|s| s != "platform_verified")
    {
        return non_grantable("unverified_speaker_identity");
    }
    if provider == IdentityProvider::A2aAgent || participant_type == "agent_peer" {
        return non_grantable("agent_peer_not_elevated");
    }
    if participant_type == "anonymous" {
        return non_grantable("anonymous_participant");
    }

    let is_internal = participant_type == "internal"
        && match home_tenant_id {
            Some(home) => tenant_id.as_deref() == Some(home),
            None => true,
        };

    if is_internal {
        return ClassifiedParticipant::Internal;
    }

    ClassifiedParticipant::External(
        RoomParticipantRef {
            provider,
            external_id,
            tenant_id,
        },
        participant_type,
    )
}

fn participant_matches(grant_ref: &RoomParticipantRef, live_ref: &RoomParticipantRef) -> bool {
    grant_ref.normalized().is_some_and(|norm| norm == *live_ref)
}

fn build_scope_decisions(
    requested_scopes: &[String],
    active_scopes: &BTreeSet<String>,
    eval_reason: &str,
) -> BTreeMap<String, ScopeDecision> {
    let mut decisions = BTreeMap::new();
    for raw in requested_scopes {
        let decision = if is_sealed_room_scope(raw) {
            ScopeDecision {
                allowed: false,
                reason: "scope_sealed".into(),
            }
        } else {
            match normalize_room_scope(raw) {
                None => ScopeDecision {
                    allowed: false,
                    reason: "scope_invalid".into(),
                },
                Some(norm) if active_scopes.contains(&norm) => ScopeDecision {
                    allowed: true,
                    reason: "granted".into(),
                },
                Some(_) => {
                    let deny_reason = match eval_reason {
                        "unapproved_external_present"
                        | "non_grantable_participant_present"
                        | "unverified_roster"
                        | "roster_not_provided"
                        | "empty_roster" => eval_reason,
                        _ => "scope_not_granted",
                    };
                    ScopeDecision {
                        allowed: false,
                        reason: deny_reason.into(),
                    }
                }
            }
        };
        decisions.insert(raw.clone(), decision);
    }
    decisions
}

/// Evaluate effective read-only project scopes for `input.room_id` against `input.grants`
/// and the live `input.roster`. Always fails closed on missing/unverified roster, any
/// non-grantable participant, or any unapproved external participant.
pub fn evaluate_room_scopes(input: &EvaluateRoomScopesInput) -> RoomScopeEvaluation {
    let room_id = input.room_id.trim().to_string();
    let home_tenant_id = normalize_optional(input.home_tenant_id.as_deref());
    let roster_verified = input.roster_verified.unwrap_or(true);
    let empty_scopes: BTreeSet<String> = BTreeSet::new();

    let finish = |active: BTreeSet<String>,
                  fail_closed: bool,
                  reason: &str,
                  unapproved: Vec<UnapprovedRoomParticipant>| {
        let scope_decisions = build_scope_decisions(&input.requested_scopes, &active, reason);
        RoomScopeEvaluation {
            room_id: room_id.clone(),
            active_scopes: active.into_iter().collect(),
            fail_closed,
            reason: reason.to_string(),
            unapproved_external_participants: unapproved,
            scope_decisions,
            sealed_invariants: RoomScopeSealedInvariants::default(),
        }
    };

    if !roster_verified {
        return finish(empty_scopes, true, "unverified_roster", vec![]);
    }

    let Some(roster) = &input.roster else {
        return finish(empty_scopes, true, "roster_not_provided", vec![]);
    };

    if roster.is_empty() {
        return finish(empty_scopes, true, "empty_roster", vec![]);
    }

    let mut externals: Vec<(RoomParticipantRef, String)> = Vec::new();
    let mut non_grantables: Vec<UnapprovedRoomParticipant> = Vec::new();

    for entry in roster {
        match classify_participant(entry, home_tenant_id.as_deref()) {
            ClassifiedParticipant::Internal => {}
            ClassifiedParticipant::External(r, pt) => externals.push((r, pt)),
            ClassifiedParticipant::NonGrantable(u) => non_grantables.push(u),
        }
    }

    if !non_grantables.is_empty() {
        return finish(
            empty_scopes,
            true,
            "non_grantable_participant_present",
            non_grantables,
        );
    }

    let effective_grants: Vec<&ScopedRoomGrant> = input
        .grants
        .iter()
        .filter(|g| g.room_id.trim() == room_id && is_room_grant_effective(g, input.now_ms))
        .collect();

    if effective_grants.is_empty() {
        let unapproved: Vec<UnapprovedRoomParticipant> = externals
            .into_iter()
            .map(|(r, pt)| UnapprovedRoomParticipant {
                provider: r.provider.as_str().to_string(),
                external_id: r.external_id,
                tenant_id: r.tenant_id,
                participant_type: pt,
                reason: "no_active_grants".into(),
            })
            .collect();
        return finish(empty_scopes, true, "no_active_grants", unapproved);
    }

    if externals.is_empty() {
        let mut union = BTreeSet::new();
        for grant in effective_grants {
            for scope in &grant.scopes {
                if let Some(norm) = normalize_room_scope(scope) {
                    union.insert(norm);
                }
            }
        }
        return finish(union, false, "scopes_active", vec![]);
    }

    let mut unapproved: Vec<UnapprovedRoomParticipant> = Vec::new();
    let mut per_external_scopes: Vec<BTreeSet<String>> = Vec::with_capacity(externals.len());

    for (ext_ref, participant_type) in externals {
        let mut covered = BTreeSet::new();
        for grant in &effective_grants {
            if grant
                .approved_participants
                .iter()
                .any(|allowed| participant_matches(allowed, &ext_ref))
            {
                for scope in &grant.scopes {
                    if let Some(norm) = normalize_room_scope(scope) {
                        covered.insert(norm);
                    }
                }
            }
        }
        if covered.is_empty() {
            unapproved.push(UnapprovedRoomParticipant {
                provider: ext_ref.provider.as_str().to_string(),
                external_id: ext_ref.external_id,
                tenant_id: ext_ref.tenant_id,
                participant_type,
                reason: "participant_not_approved".into(),
            });
        } else {
            per_external_scopes.push(covered);
        }
    }

    if !unapproved.is_empty() {
        return finish(
            empty_scopes,
            true,
            "unapproved_external_present",
            unapproved,
        );
    }

    let mut iter = per_external_scopes.into_iter();
    let mut intersection = iter.next().unwrap_or_default();
    for set in iter {
        intersection = intersection.intersection(&set).cloned().collect();
    }

    if intersection.is_empty() {
        return finish(empty_scopes, true, "no_common_scope", vec![]);
    }

    finish(intersection, false, "scopes_active", vec![])
}

pub trait RoomGrantStore {
    fn get(&self, id: &str) -> Result<Option<ScopedRoomGrant>>;
    fn put(&self, id: &str, grant: &ScopedRoomGrant) -> Result<()>;
    fn delete(&self, id: &str) -> Result<()>;
    fn list_all(&self) -> Result<Vec<ScopedRoomGrant>>;
}

/// `<friendsDir>/_room_grants`.
pub fn room_grants_dir_for(friends_dir: &Path) -> PathBuf {
    friends_dir.join("_room_grants")
}
