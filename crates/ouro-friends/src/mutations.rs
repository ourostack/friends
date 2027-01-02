//! Read-modify-write helpers over a compare-and-set `FriendStore`: trust, access, notes and
//! token accounting. Each retries from a fresh read when it loses a race, so a token write can
//! never undo a concurrent trust downgrade.

use crate::error::{FriendsError, Result};
use crate::iso::now_iso;
use crate::store::{FriendStore, PutOptions};
use crate::types::*;
use serde_json::{json, Number, Value};

pub const MAX_CAS_ATTEMPTS: u32 = 8;

pub fn retry_on_stale<T>(mut operation: impl FnMut() -> Result<T>) -> Result<T> {
    let mut attempt = 1;
    loop {
        match operation() {
            Err(FriendsError::Stale { .. }) if attempt < MAX_CAS_ATTEMPTS => attempt += 1,
            other => return other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpStatus {
    Saved,
    Updated,
    NotFound,
    OverrideRequired,
    ConflictRequiresOperator,
    RedirectedToName,
    Invalid,
}

#[derive(Debug, Clone)]
pub struct OpResult {
    pub ok: bool,
    pub status: OpStatus,
    pub message: Option<String>,
    pub record: Option<FriendRecord>,
    /// Set by `set_friend_trust` when the change dropped a legacy delegation grant.
    pub delegation_suspended: bool,
}

impl OpResult {
    fn fail(status: OpStatus, message: impl Into<String>) -> OpResult {
        OpResult {
            ok: false,
            status,
            message: Some(message.into()),
            record: None,
            delegation_suspended: false,
        }
    }

    fn done(status: OpStatus, record: FriendRecord) -> OpResult {
        OpResult {
            ok: true,
            status,
            message: None,
            record: Some(record),
            delegation_suspended: false,
        }
    }
}

fn save(store: &dyn FriendStore, current: &FriendRecord, updated: &FriendRecord) -> Result<()> {
    store.put(
        &updated.id,
        updated,
        PutOptions {
            expected_generation: Some(current.record_generation),
        },
    )
}

/// Set a friend's trust level; `role` tracks it. Moving below family drops a legacy
/// record-held delegation grant, and an explicit raise supersedes the DID-change reset marker.
pub fn set_friend_trust(
    store: &dyn FriendStore,
    friend_id: &str,
    level: TrustLevel,
) -> Result<OpResult> {
    retry_on_stale(|| {
        let Some(current) = store.get(friend_id)? else {
            return Ok(OpResult::fail(
                OpStatus::NotFound,
                "friend record not found",
            ));
        };
        let suspends = level != TrustLevel::Family && current.delegation_grant.is_some();
        let raised = level.rank() > current.trust_level.rank();
        let mut updated = current.clone();
        if suspends {
            updated.delegation_grant = None;
        }
        if raised {
            updated.trust_reset = None;
        }
        updated.trust_level = level;
        updated.role = level.as_str().to_string();
        updated.updated_at = now_iso();
        // Setting a chosen level to what it already is keeps who chose it and their words.
        let already_chosen = current
            .trust_source
            .as_ref()
            .is_some_and(|source| source.is_chosen() && source.level == level)
            && current.trust_level == level;
        if !already_chosen {
            updated.trust_source = Some(TrustSource::new(
                level,
                TrustSourceHow::Direct,
                &updated.updated_at,
            ));
        }
        save(store, &current, &updated)?;
        let mut result = OpResult::done(OpStatus::Updated, updated);
        result.delegation_suspended = suspends;
        Ok(result)
    })
}

#[derive(Debug, Clone, Default)]
pub struct SetAccessInput {
    pub admission_state: Option<AdmissionState>,
    pub initiative_policy: Option<InitiativePolicy>,
    /// `Some(Some(id))` sets a profile, `Some(None)` clears it.
    pub capability_profile_id: Option<Option<String>>,
}

/// Change admission, initiative or capability profile without touching trust. A peer with a
/// pending DID trust reset may only be locked down, never granted authority.
pub fn set_friend_access(
    store: &dyn FriendStore,
    friend_id: &str,
    input: &SetAccessInput,
) -> Result<OpResult> {
    if input.admission_state.is_none()
        && input.initiative_policy.is_none()
        && input.capability_profile_id.is_none()
    {
        return Ok(OpResult::fail(
            OpStatus::Invalid,
            "set_access needs at least one of admissionState, initiativePolicy, or capabilityProfileId",
        ));
    }
    let profile: Option<Option<String>> = match &input.capability_profile_id {
        None => None,
        Some(None) => Some(None),
        Some(Some(id)) => {
            let trimmed = id.trim();
            if trimmed.is_empty() {
                return Ok(OpResult::fail(
                    OpStatus::Invalid,
                    "capabilityProfileId must be a non-empty string or null to clear it",
                ));
            }
            Some(Some(trimmed.to_string()))
        }
    };
    retry_on_stale(|| {
        let Some(current) = store.get(friend_id)? else {
            return Ok(OpResult::fail(
                OpStatus::NotFound,
                "friend record not found",
            ));
        };
        let grants_authority = input.admission_state == Some(AdmissionState::Active)
            || input
                .initiative_policy
                .is_some_and(|p| p != InitiativePolicy::None)
            || matches!(profile, Some(Some(_)));
        if current.trust_reset.is_some() && grants_authority {
            return Ok(OpResult::fail(
                OpStatus::ConflictRequiresOperator,
                "this peer has a pending DID trust reset; only lock-down access changes are allowed until trust is raised with set_trust",
            ));
        }
        let mut updated = current.clone();
        if let Some(state) = input.admission_state {
            updated.admission_state = state;
        }
        if let Some(policy) = input.initiative_policy {
            updated.initiative_policy = policy;
        }
        if let Some(p) = &profile {
            updated.capability_profile_id = p.clone();
        }
        updated.updated_at = now_iso();
        save(store, &current, &updated)?;
        Ok(OpResult::done(OpStatus::Updated, updated))
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteType {
    Name,
    ToolPreference,
    Note,
}

pub struct ApplyNoteInput {
    pub note_type: NoteType,
    pub key: Option<String>,
    pub content: String,
    pub override_existing: bool,
    pub provenance: Option<Value>,
}

/// Write a friend's name, a tool preference, or a general note.
pub fn apply_friend_note(
    store: &dyn FriendStore,
    friend_id: &str,
    input: &ApplyNoteInput,
) -> Result<OpResult> {
    if input.content.is_empty() {
        return Ok(OpResult::fail(
            OpStatus::Invalid,
            "a content value is required",
        ));
    }
    let key = input.key.as_deref().filter(|k| !k.is_empty());
    if matches!(input.note_type, NoteType::ToolPreference | NoteType::Note) && key.is_none() {
        return Ok(OpResult::fail(
            OpStatus::Invalid,
            "a key is required for tool_preference or note",
        ));
    }
    retry_on_stale(|| {
        let Some(record) = store.get(friend_id)? else {
            return Ok(OpResult::fail(
                OpStatus::NotFound,
                "friend record not found",
            ));
        };
        let now = now_iso();
        let mut updated = record.clone();
        updated.updated_at = now.clone();
        let status = match (input.note_type, key) {
            (NoteType::Name, _) => {
                updated.name = input.content.clone();
                OpStatus::Saved
            }
            (NoteType::ToolPreference, Some(k)) => {
                if let Some(existing) = record.tool_preferences.get(k) {
                    if !input.override_existing {
                        return Ok(OpResult::fail(
                            OpStatus::OverrideRequired,
                            format!(
                                "a tool preference already exists for '{k}': \"{}\"",
                                display(existing)
                            ),
                        ));
                    }
                }
                updated
                    .tool_preferences
                    .insert(k.to_string(), Value::String(input.content.clone()));
                OpStatus::Saved
            }
            (NoteType::Note, Some("name")) => {
                updated.name = input.content.clone();
                OpStatus::RedirectedToName
            }
            (NoteType::Note, Some(k)) => {
                if let Some(existing) = record.notes.get(k) {
                    if !input.override_existing {
                        let value = existing.get("value").map(display).unwrap_or_default();
                        return Ok(OpResult::fail(
                            OpStatus::OverrideRequired,
                            format!("a note already exists for '{k}': \"{value}\""),
                        ));
                    }
                }
                let mut note = json!({ "value": input.content, "savedAt": now });
                if let Some(p) = &input.provenance {
                    note["provenance"] = p.clone();
                }
                updated.notes.insert(k.to_string(), note);
                OpStatus::Saved
            }
            _ => unreachable!("key presence validated above"),
        };
        save(store, &record, &updated)?;
        Ok(OpResult::done(status, updated))
    })
}

fn display(v: &Value) -> String {
    v.as_str().map_or_else(|| v.to_string(), str::to_string)
}

/// Add a turn's output tokens to the friend's total. `false` for no output tokens or a missing friend.
pub fn accumulate_friend_tokens(
    store: &dyn FriendStore,
    friend_id: &str,
    output_tokens: u64,
) -> Result<bool> {
    if output_tokens == 0 {
        return Ok(false);
    }
    retry_on_stale(|| {
        let Some(record) = store.get(friend_id)? else {
            return Ok(false);
        };
        let mut updated = record.clone();
        let current = record.total_tokens.as_f64().unwrap_or(0.0);
        let total = current + output_tokens as f64;
        updated.total_tokens = if total.fract() == 0.0 && total < 9.0e15 {
            Number::from(total as u64)
        } else {
            Number::from_f64(total).unwrap_or_else(|| Number::from(0))
        };
        updated.updated_at = now_iso();
        save(store, &record, &updated)?;
        Ok(true)
    })
}
