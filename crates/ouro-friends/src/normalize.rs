//! Read-side normalization: what is on disk (possibly legacy, possibly damaged) becomes a
//! current `FriendRecord`. Every rule mirrors the TypeScript `FileFriendStore.normalize`, and
//! damage always reads as less authority, never more.

use crate::iso::{is_canonical_instant, parse_iso_ms};
use crate::types::*;
use serde_json::{Map, Number, Value};

fn obj(v: &Value) -> Option<&Map<String, Value>> {
    v.as_object()
}

fn str_of(m: &Map<String, Value>, key: &str) -> Option<String> {
    m.get(key).and_then(Value::as_str).map(str::to_string)
}

fn safe_u64(v: Option<&Value>) -> Option<u64> {
    // Number.isSafeInteger: integral and within 2^53 - 1.
    let n = v?.as_number()?;
    let value = if let Some(u) = n.as_u64() {
        u
    } else {
        let f = n.as_f64()?;
        if f.fract() != 0.0 || f < 0.0 {
            return None;
        }
        f as u64
    };
    (value <= 9_007_199_254_740_991).then_some(value)
}

fn parse_enum<T: std::str::FromStr>(v: Option<&Value>) -> Option<T> {
    v.and_then(Value::as_str).and_then(|s| s.parse().ok())
}

fn normalize_delegation_grant(raw: Option<&Value>) -> Option<DelegationGrant> {
    let g = obj(raw?)?;
    let mut keys: Vec<&str> = g.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != ["grantedAt", "scope", "source"] || g.get("scope")?.as_str()? != "principal_commands"
    {
        return None;
    }
    let granted_at = g.get("grantedAt")?.as_str()?;
    let source = g.get("source")?.as_str()?;
    // Date.parse on arbitrary text accepts more than ISO; the strict ISO parse only narrows it.
    if source.trim().is_empty() || !date_parses(granted_at) {
        return None;
    }
    Some(DelegationGrant {
        scope: DelegationScope::PrincipalCommands,
        granted_at: granted_at.to_string(),
        source: source.to_string(),
    })
}

/// `Date.parse` finiteness for the formats this package writes (ISO-8601, with or without
/// fractional seconds). Looser legacy formats are treated as unparseable, which fails closed.
fn date_parses(text: &str) -> bool {
    parse_iso_ms(text).is_some()
}

fn normalize_preference(raw: &Value) -> Option<Value> {
    let p = obj(raw)?;
    let value = p.get("value")?;
    match value {
        Value::String(_) | Value::Bool(_) => {}
        Value::Number(n) if n.as_f64().is_some_and(f64::is_finite) => {}
        _ => return None,
    }
    let provenance = p.get("provenance")?.as_str()?;
    if !matches!(provenance, "stated" | "observed" | "default") {
        return None;
    }
    let version = safe_u64(p.get("version"))?;
    if version < 1 {
        return None;
    }
    let source = p.get("source")?.as_str()?;
    if source.trim().is_empty() {
        return None;
    }
    let mut out = Map::new();
    out.insert("value".into(), value.clone());
    out.insert("provenance".into(), Value::String(provenance.into()));
    out.insert("version".into(), Value::from(version));
    out.insert("source".into(), Value::String(source.into()));
    match p.get("expiresAt") {
        None => {}
        Some(Value::String(s)) if is_canonical_instant(s) => {
            out.insert("expiresAt".into(), Value::String(s.clone()));
        }
        Some(_) => return None,
    }
    Some(Value::Object(out))
}

fn normalize_relationship_policy(raw: Option<&Value>) -> RelationshipPolicy {
    let Some(p) = raw.and_then(obj) else {
        return RelationshipPolicy::default();
    };
    let schema_ok = p.get("schemaVersion").and_then(Value::as_u64) == Some(1);
    let Some(version) = safe_u64(p.get("version")) else {
        return RelationshipPolicy::default();
    };
    if !schema_ok {
        return RelationshipPolicy::default();
    }
    let preferences = p
        .get("preferences")
        .and_then(obj)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| normalize_preference(v).map(|n| (k.clone(), n)))
                .collect()
        })
        .unwrap_or_default();
    RelationshipPolicy {
        schema_version: 1,
        version,
        preferences,
    }
}

fn normalize_trust_source(raw: Option<&Value>) -> Option<TrustSource> {
    let r = obj(raw?)?;
    Some(TrustSource {
        level: parse_enum(r.get("level"))?,
        how: serde_json::from_value(r.get("how")?.as_str()?.into()).ok()?,
        at: str_of(r, "at")?,
        by: str_of(r, "by"),
        words: str_of(r, "words"),
        from: str_of(r, "from"),
    })
}

fn normalize_trust_reset(raw: Option<&Value>) -> Option<TrustReset> {
    let r = obj(raw?)?;
    let reason = match r.get("reason")?.as_str()? {
        "did_changed" => TrustResetReason::DidChanged,
        "did_adopted" => TrustResetReason::DidAdopted,
        _ => return None,
    };
    let at = str_of(r, "at")?;
    let previous_did = match r.get("previousDid") {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return None,
    };
    let previous_trust = parse_enum(r.get("previousTrust"))?;
    Some(TrustReset {
        at,
        reason,
        previous_did,
        previous_trust,
    })
}

fn normalize_imported_external_ids(raw: Option<&Value>) -> Option<Vec<ImportedExternalId>> {
    let arr = raw?.as_array()?;
    let kept: Vec<ImportedExternalId> = arr
        .iter()
        .filter_map(|entry| {
            let e = obj(entry)?;
            let provider = parse_enum(e.get("provider"))?;
            let external_id = str_of(e, "externalId")?;
            let imported_at = str_of(e, "importedAt")?;
            let by = obj(e.get("assertedBy")?)?;
            let agent_id = str_of(by, "agentId")?;
            Some(ImportedExternalId {
                provider,
                external_id,
                tenant_id: str_of(e, "tenantId"),
                asserted_by: AgentAttribution {
                    agent_id: Some(agent_id),
                    agent_name: str_of(by, "agentName"),
                },
                imported_at,
            })
        })
        .collect();
    (!kept.is_empty()).then_some(kept)
}

fn normalize_identity(raw: Option<&Value>) -> Option<AgentIdentity> {
    let id = obj(raw?)?;
    let did = str_of(id, "did").filter(|d| !d.is_empty())?;
    Some(AgentIdentity {
        did,
        pinned_key: str_of(id, "pinnedKey"),
        handle: str_of(id, "handle"),
        pinned_at: str_of(id, "pinnedAt"),
    })
}

fn normalize_relay(raw: Option<&Value>) -> Option<RelayCoords> {
    let r = obj(raw?)?;
    Some(RelayCoords {
        url: str_of(r, "url")?,
        handle: str_of(r, "handle")?,
    })
}

fn normalize_mailbox(raw: Option<&Value>) -> Option<MailboxCoords> {
    let m = obj(raw?)?;
    Some(MailboxCoords {
        repo: str_of(m, "repo")?,
        self_outbox_agent_id: str_of(m, "selfOutboxAgentId")?,
    })
}

fn normalize_a2a(raw: Option<&Value>) -> Option<A2aMeta> {
    let m = obj(raw?)?;
    let a2a = A2aMeta {
        card_url: str_of(m, "cardUrl"),
        endpoint_url: str_of(m, "endpointUrl"),
        agent_id: str_of(m, "agentId"),
        protocol_version: str_of(m, "protocolVersion"),
        relay: normalize_relay(m.get("relay")),
        did: str_of(m, "did"),
    };
    (!crate::types::a2a_is_empty(&a2a)).then_some(a2a)
}

fn normalize_agent_meta(raw: Option<&Value>) -> Option<AgentMeta> {
    let m = obj(raw?)?;
    let bundle_name = str_of(m, "bundleName")?;
    // The mailbox moved from `a2a.mailbox` to the top level; legacy records migrate on read.
    let mailbox = normalize_mailbox(m.get("mailbox")).or_else(|| {
        m.get("a2a")
            .and_then(obj)
            .and_then(|a| normalize_mailbox(a.get("mailbox")))
    });
    Some(AgentMeta {
        bundle_name,
        familiarity: m
            .get("familiarity")
            .and_then(Value::as_number)
            .cloned()
            .unwrap_or_else(|| Number::from(0)),
        shared_missions: m
            .get("sharedMissions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        outcomes: m
            .get("outcomes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        identity: normalize_identity(m.get("identity")),
        a2a: normalize_a2a(m.get("a2a")),
        mailbox,
    })
}

/// Normalize raw JSON into a current record. `None` when `raw` is not an object with a string
/// `id` (an unreadable record reads as absent). `now` stamps missing timestamps.
pub fn normalize_friend_record(raw: &Value, now: &str) -> Option<FriendRecord> {
    let r = obj(raw)?;
    let id = str_of(r, "id")?;
    let trust_level = parse_enum(r.get("trustLevel")).unwrap_or(TrustLevel::Friend);
    let kind = parse_enum(r.get("kind")).unwrap_or(Kind::Human);
    let role = r
        .get("role")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("friend")
        .to_string();
    let capability_profile_id = r
        .get("capabilityProfileId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let connections = r
        .get("connections")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|c| {
                    let c = obj(c)?;
                    Some(FriendConnection {
                        name: str_of(c, "name")?,
                        relationship: str_of(c, "relationship")?,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let external_ids = r
        .get("externalIds")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|e| serde_json::from_value(e.clone()).ok())
                .collect()
        })
        .unwrap_or_default();
    let tenant_memberships = r
        .get("tenantMemberships")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|t| t.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let object_or_empty = |key: &str| r.get(key).and_then(obj).cloned().unwrap_or_default();
    let imported_outcomes = r.get("importedOutcomes").and_then(obj).map(|m| {
        m.iter()
            .filter(|(_, v)| v.is_array())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<Map<_, _>>()
    });
    let recordish_str = |key: &str| str_of(r, key).unwrap_or_else(|| now.to_string());
    Some(FriendRecord {
        id,
        record_incarnation: str_of(r, "recordIncarnation").filter(|s| !s.is_empty()),
        record_generation: safe_u64(r.get("recordGeneration")).unwrap_or(0),
        name: str_of(r, "name").unwrap_or_default(),
        role,
        trust_level,
        admission_state: parse_enum(r.get("admissionState")).unwrap_or(AdmissionState::Unverified),
        initiative_policy: parse_enum(r.get("initiativePolicy")).unwrap_or(InitiativePolicy::None),
        relationship_policy: normalize_relationship_policy(r.get("relationshipPolicy")),
        capability_profile_id,
        delegation_grant: normalize_delegation_grant(r.get("delegationGrant")),
        connections,
        external_ids,
        tenant_memberships,
        tool_preferences: object_or_empty("toolPreferences"),
        notes: object_or_empty("notes"),
        imported_notes: r.get("importedNotes").and_then(obj).cloned(),
        imported_external_ids: normalize_imported_external_ids(r.get("importedExternalIds")),
        imported_outcomes,
        trust_reset: normalize_trust_reset(r.get("trustReset")),
        trust_source: normalize_trust_source(r.get("trustSource")),
        total_tokens: r
            .get("totalTokens")
            .and_then(Value::as_number)
            .cloned()
            .unwrap_or_else(|| Number::from(0)),
        created_at: recordish_str("createdAt"),
        updated_at: recordish_str("updatedAt"),
        schema_version: r
            .get("schemaVersion")
            .and_then(Value::as_number)
            .cloned()
            .unwrap_or_else(|| Number::from(1)),
        kind,
        agent_meta: if kind == Kind::Agent {
            normalize_agent_meta(r.get("agentMeta"))
        } else {
            None
        },
    })
}
