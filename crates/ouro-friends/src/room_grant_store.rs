//! `FileRoomGrantStore` and store-backed scoped room grant lifecycle (`grant_room_scope`,
//! `revoke_room_scope`, `revoke_room_scopes_for_room`, `evaluate_room_scopes_with_store`).

use crate::error::{FriendsError, Result};
use crate::iso::{format_iso, is_iso_date, now_iso, parse_iso_ms};
use crate::room_grants::{
    evaluate_room_scopes, is_grantable_room_scope, is_sealed_room_scope,
    is_verified_room_grant_owner, normalize_room_scope, EvaluateRoomScopesInput, RoomGrantStore,
    RoomParticipantRef, RoomRosterEntry, RoomScopeEvaluation, ScopedRoomGrant,
    MAX_ROOM_GRANT_TTL_SECONDS,
};
use crate::safe_id::is_safe_record_id;
use crate::store::FriendStore;
use crate::types::{AdmissionState, IdentityProvider, Kind};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

pub struct FileRoomGrantStore {
    dir: PathBuf,
}

fn scalar_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

impl FileRoomGrantStore {
    pub fn new(path: impl AsRef<Path>) -> Result<FileRoomGrantStore> {
        fs::create_dir_all(path.as_ref())?;
        Ok(FileRoomGrantStore {
            dir: path.as_ref().to_path_buf(),
        })
    }

    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn read_json(&self, path: &Path) -> Option<Value> {
        let text = fs::read_to_string(path).ok()?;
        serde_json::from_str::<Value>(&text)
            .ok()
            .filter(Value::is_object)
    }

    /// Normalize a stored room grant from disk. Damage reads as less consent, never more:
    /// any invalid/sealed scope, missing room/owner, or malformed participant returns `None`.
    fn normalize(raw: &Value, id: &str) -> Option<ScopedRoomGrant> {
        let m = raw.as_object()?;
        let room_id = m.get("roomId")?.as_str()?.trim().to_string();
        let granted_by = m.get("grantedBy")?.as_str()?.trim().to_string();
        if room_id.is_empty() || granted_by.is_empty() {
            return None;
        }
        let raw_scopes = m.get("scopes")?.as_array()?;
        if raw_scopes.is_empty() {
            return None;
        }
        let mut scopes_set = BTreeSet::new();
        for entry in raw_scopes {
            let s = entry.as_str()?;
            let norm = normalize_room_scope(s)?;
            scopes_set.insert(norm);
        }
        let mut approved_participants = Vec::new();
        if let Some(arr) = m.get("approvedParticipants") {
            let list = arr.as_array()?;
            for item in list {
                let obj = item.as_object()?;
                let provider: IdentityProvider = obj.get("provider")?.as_str()?.parse().ok()?;
                let external_id = obj.get("externalId")?.as_str()?.to_string();
                let tenant_id = match obj.get("tenantId") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(_) => return None,
                };
                let normalized = RoomParticipantRef {
                    provider,
                    external_id,
                    tenant_id,
                }
                .normalized()?;
                if !approved_participants.contains(&normalized) {
                    approved_participants.push(normalized);
                }
            }
        }
        let granted_at = m
            .get("grantedAt")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(now_iso);
        let reason = m
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        Some(ScopedRoomGrant {
            id: id.to_string(),
            room_id,
            scopes: scopes_set.into_iter().collect(),
            approved_participants,
            granted_by,
            granted_at,
            expires_at: m.get("expiresAt").map(scalar_text),
            revoked_at: m.get("revokedAt").map(scalar_text),
            reason,
        })
    }
}

impl RoomGrantStore for FileRoomGrantStore {
    fn get(&self, id: &str) -> Result<Option<ScopedRoomGrant>> {
        if !is_safe_record_id(id) {
            return Ok(None);
        }
        Ok(self
            .read_json(&self.file(id))
            .and_then(|raw| Self::normalize(&raw, id)))
    }

    fn put(&self, id: &str, grant: &ScopedRoomGrant) -> Result<()> {
        if !is_safe_record_id(id) {
            return Err(FriendsError::InvalidId("room grant id"));
        }
        if grant.scopes.is_empty() || !grant.scopes.iter().all(|s| is_grantable_room_scope(s)) {
            return Err(FriendsError::InvalidScope);
        }
        let mut stored = grant.clone();
        stored.id = id.to_string();
        let value = serde_json::to_value(&stored)?;
        let normalized = Self::normalize(&value, id).ok_or(FriendsError::InvalidScope)?;
        let body = serde_json::to_string_pretty(&normalized)?;
        let target = self.file(id);
        let temp = PathBuf::from(format!("{}.{}.tmp", target.display(), crate::random_uuid()));
        let result = (|| -> Result<()> {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&temp)?;
            file.write_all(body.as_bytes())?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &target)?;
            Ok(())
        })();
        let _ = fs::remove_file(&temp);
        result
    }

    fn delete(&self, id: &str) -> Result<()> {
        if !is_safe_record_id(id) {
            return Err(FriendsError::InvalidId("room grant id"));
        }
        match fs::remove_file(self.file(id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    fn list_all(&self) -> Result<Vec<ScopedRoomGrant>> {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Ok(vec![]);
        };
        let mut names: Vec<String> = entries
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut out = Vec::new();
        for name in names {
            let Some(id) = name.strip_suffix(".json") else {
                continue;
            };
            if !is_safe_record_id(id) {
                continue;
            }
            if let Some(grant) = self
                .read_json(&self.dir.join(&name))
                .and_then(|raw| Self::normalize(&raw, id))
            {
                out.push(grant);
            }
        }
        Ok(out)
    }
}

#[derive(Debug, Clone)]
pub struct GrantRoomScopeInput {
    pub room_id: String,
    pub scopes: Vec<String>,
    pub granted_by: String,
    pub approved_participants: Vec<RoomParticipantRef>,
    pub expires_at: Option<String>,
    pub ttl_seconds: Option<i64>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantRoomScopeStatus {
    Granted,
    Unauthorized,
    ForbiddenScope,
    Invalid,
}

#[derive(Debug, Clone)]
pub struct GrantRoomScopeResult {
    pub ok: bool,
    pub status: GrantRoomScopeStatus,
    pub grant: Option<ScopedRoomGrant>,
    pub message: Option<String>,
}

/// Mint and persist an owner-authorized scoped room grant.
pub fn grant_room_scope(
    friends: &dyn FriendStore,
    room_grants: &dyn RoomGrantStore,
    input: GrantRoomScopeInput,
    now_ms: i64,
) -> Result<GrantRoomScopeResult> {
    let fail = |status: GrantRoomScopeStatus, msg: String| {
        Ok(GrantRoomScopeResult {
            ok: false,
            status,
            grant: None,
            message: Some(msg),
        })
    };

    let room_id = input.room_id.trim().to_string();
    if room_id.is_empty() {
        return fail(GrantRoomScopeStatus::Invalid, "room_id is required".into());
    }
    let granted_by = input.granted_by.trim().to_string();
    if granted_by.is_empty() {
        return fail(
            GrantRoomScopeStatus::Invalid,
            "granted_by (verified owner friend id) is required".into(),
        );
    }

    let Some(owner) = friends.get(&granted_by)? else {
        return fail(
            GrantRoomScopeStatus::Unauthorized,
            "granted_by must reference a verified active human family owner".into(),
        );
    };
    if !is_verified_room_grant_owner(&owner) {
        return fail(
            GrantRoomScopeStatus::Unauthorized,
            "only an active human family owner with no pending trust reset may grant room scopes"
                .into(),
        );
    }

    if input.scopes.is_empty() {
        return fail(
            GrantRoomScopeStatus::Invalid,
            "at least one project scope is required".into(),
        );
    }

    let mut normalized_scopes = BTreeSet::new();
    for raw_scope in &input.scopes {
        if is_sealed_room_scope(raw_scope) {
            return fail(
                GrantRoomScopeStatus::ForbiddenScope,
                format!(
                    "scope '{raw_scope}' is structurally sealed and cannot be granted to a room"
                ),
            );
        }
        let Some(norm) = normalize_room_scope(raw_scope) else {
            return fail(
                GrantRoomScopeStatus::Invalid,
                format!("scope '{raw_scope}' is invalid; use lowercase project scope identifiers such as 'q1-pilot'"),
            );
        };
        normalized_scopes.insert(norm);
    }

    let mut approved_participants = Vec::new();
    for participant in &input.approved_participants {
        let Some(norm) = participant.normalized() else {
            return fail(
                GrantRoomScopeStatus::Invalid,
                "approved participants must have a non-empty externalId and a human identity provider (never a2a-agent)".into(),
            );
        };
        if !approved_participants.contains(&norm) {
            approved_participants.push(norm);
        }
    }

    if input.expires_at.is_some() && input.ttl_seconds.is_some() {
        return fail(
            GrantRoomScopeStatus::Invalid,
            "pass either expires_at or ttl_seconds, not both".into(),
        );
    }

    let expires_at = if let Some(exp) = input.expires_at {
        if !is_iso_date(&exp) {
            return fail(
                GrantRoomScopeStatus::Invalid,
                "expires_at must be a valid ISO 8601 date or timestamp".into(),
            );
        }
        if !parse_iso_ms(&exp).is_some_and(|ms| ms > now_ms) {
            return fail(
                GrantRoomScopeStatus::Invalid,
                "expires_at must be in the future".into(),
            );
        }
        Some(exp)
    } else if let Some(ttl) = input.ttl_seconds {
        if !(1..=MAX_ROOM_GRANT_TTL_SECONDS).contains(&ttl) {
            return fail(
                GrantRoomScopeStatus::Invalid,
                format!("ttl_seconds must be between 1 and {MAX_ROOM_GRANT_TTL_SECONDS}"),
            );
        }
        Some(format_iso(now_ms.saturating_add(ttl.saturating_mul(1000))))
    } else {
        None
    };

    let reason = input
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let grant = ScopedRoomGrant {
        id: crate::random_uuid(),
        room_id,
        scopes: normalized_scopes.into_iter().collect(),
        approved_participants,
        granted_by,
        granted_at: format_iso(now_ms),
        expires_at,
        revoked_at: None,
        reason,
    };
    room_grants.put(&grant.id, &grant)?;
    Ok(GrantRoomScopeResult {
        ok: true,
        status: GrantRoomScopeStatus::Granted,
        grant: Some(grant),
        message: None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevokeRoomScopeStatus {
    Revoked,
    NotFound,
    Noop,
    Invalid,
    Unauthorized,
}

#[derive(Debug, Clone)]
pub struct RevokeRoomScopeResult {
    pub ok: bool,
    pub status: RevokeRoomScopeStatus,
    pub revoked_count: usize,
    pub grants: Vec<ScopedRoomGrant>,
    pub message: Option<String>,
}

/// Revoke a single scoped room grant by id (tombstoned with `revoked_at` so audit survives).
pub fn revoke_room_scope(
    room_grants: &dyn RoomGrantStore,
    grant_id: &str,
    now_ms: i64,
) -> Result<RevokeRoomScopeResult> {
    if !is_safe_record_id(grant_id) {
        return Ok(RevokeRoomScopeResult {
            ok: false,
            status: RevokeRoomScopeStatus::Invalid,
            revoked_count: 0,
            grants: vec![],
            message: Some("invalid room grant id".into()),
        });
    }
    let Some(grant) = room_grants.get(grant_id)? else {
        return Ok(RevokeRoomScopeResult {
            ok: false,
            status: RevokeRoomScopeStatus::NotFound,
            revoked_count: 0,
            grants: vec![],
            message: Some("room grant not found".into()),
        });
    };
    if grant.revoked_at.is_some() {
        return Ok(RevokeRoomScopeResult {
            ok: true,
            status: RevokeRoomScopeStatus::Noop,
            revoked_count: 0,
            grants: vec![grant],
            message: None,
        });
    }
    let mut revoked = grant;
    revoked.id = grant_id.to_string();
    revoked.revoked_at = Some(format_iso(now_ms));
    room_grants.put(grant_id, &revoked)?;
    Ok(RevokeRoomScopeResult {
        ok: true,
        status: RevokeRoomScopeStatus::Revoked,
        revoked_count: 1,
        grants: vec![revoked],
        message: None,
    })
}

/// Revoke all unrevoked scoped room grants for a room (e.g. session close or immediate seal).
pub fn revoke_room_scopes_for_room(
    room_grants: &dyn RoomGrantStore,
    room_id: &str,
    now_ms: i64,
) -> Result<RevokeRoomScopeResult> {
    let trimmed = room_id.trim();
    if trimmed.is_empty() {
        return Ok(RevokeRoomScopeResult {
            ok: false,
            status: RevokeRoomScopeStatus::Invalid,
            revoked_count: 0,
            grants: vec![],
            message: Some("room_id is required".into()),
        });
    }
    let all = room_grants.list_all()?;
    let mut revoked_grants = Vec::new();
    let ts = format_iso(now_ms);
    for mut grant in all {
        if grant.room_id != trimmed || grant.revoked_at.is_some() {
            continue;
        }
        grant.revoked_at = Some(ts.clone());
        room_grants.put(&grant.id, &grant)?;
        revoked_grants.push(grant);
    }
    let status = if revoked_grants.is_empty() {
        RevokeRoomScopeStatus::Noop
    } else {
        RevokeRoomScopeStatus::Revoked
    };
    Ok(RevokeRoomScopeResult {
        ok: true,
        status,
        revoked_count: revoked_grants.len(),
        grants: revoked_grants,
        message: None,
    })
}

/// Store-backed evaluation: filters grants to those whose `granted_by` is STILL a verified
/// active human `family` owner in `friends`, validates internal roster standing against
/// `friends` (downgrading stored agents, revoked accounts, or pending trust resets), and
/// runs pure `evaluate_room_scopes`.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_room_scopes_with_store(
    friends: &dyn FriendStore,
    room_grants: &dyn RoomGrantStore,
    room_id: &str,
    roster: Option<Vec<RoomRosterEntry>>,
    home_tenant_id: Option<String>,
    roster_verified: Option<bool>,
    requested_scopes: Vec<String>,
    now_ms: i64,
) -> Result<RoomScopeEvaluation> {
    let all = room_grants.list_all()?;
    let mut verified_grants = Vec::new();
    for grant in all {
        if grant.room_id != room_id.trim() {
            continue;
        }
        if let Some(owner) = friends.get(&grant.granted_by)? {
            if is_verified_room_grant_owner(&owner) {
                verified_grants.push(grant);
            }
        }
    }
    let checked_roster = match roster {
        None => None,
        Some(entries) => {
            let mut out = Vec::with_capacity(entries.len());
            for mut entry in entries {
                if entry.participant_type.as_deref() == Some("internal")
                    && !entry.external_id.trim().is_empty()
                {
                    if let Some(friend) = friends.find_by_external_id(
                        &entry.provider,
                        entry.external_id.trim(),
                        entry.tenant_id.as_deref(),
                    )? {
                        if friend.kind == Kind::Agent {
                            entry.participant_type = Some("agent_peer".into());
                        } else if friend.admission_state == AdmissionState::Revoked
                            || friend.trust_reset.is_some()
                        {
                            entry.authenticated = Some(false);
                        }
                    }
                }
                out.push(entry);
            }
            Some(out)
        }
    };
    Ok(evaluate_room_scopes(&EvaluateRoomScopesInput {
        room_id: room_id.to_string(),
        grants: verified_grants,
        roster: checked_roster,
        home_tenant_id,
        roster_verified,
        requested_scopes,
        now_ms,
    }))
}
