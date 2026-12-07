use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinnedGrantCheck {
    Ok,
    Malformed,
    DidMismatch,
    Expired,
}

const GRANT_KEYS: [&str; 5] = ["scope", "did", "grantedAt", "source", "expiresAt"];
const REQUIRED_KEYS: [&str; 4] = ["scope", "did", "grantedAt", "source"];

fn non_blank(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.trim().is_empty())
}

/// Check one host-pinned delegation grant against the signer DID and the time. Exact-key shape
/// first (anything else is `Malformed`), then DID, then expiry. Fails closed.
pub fn check_pinned_delegation_grant(grant: &Value, did: &str, now_ms: i64) -> PinnedGrantCheck {
    let Some(g) = grant.as_object() else {
        return PinnedGrantCheck::Malformed;
    };
    if g.keys().any(|k| !GRANT_KEYS.contains(&k.as_str()))
        || REQUIRED_KEYS.iter().any(|k| !g.contains_key(*k))
    {
        return PinnedGrantCheck::Malformed;
    }
    let granted_ok = g
        .get("grantedAt")
        .and_then(Value::as_str)
        .is_some_and(|s| crate::iso::parse_iso_ms(s).is_some());
    if g.get("scope").and_then(Value::as_str) != Some("principal_commands")
        || non_blank(g.get("did")).is_none()
        || non_blank(g.get("source")).is_none()
        || !granted_ok
        || g.get("expiresAt").is_some_and(|e| !e.is_string())
    {
        return PinnedGrantCheck::Malformed;
    }
    if g.get("did").and_then(Value::as_str) != Some(did) {
        return PinnedGrantCheck::DidMismatch;
    }
    if let Some(expires) = g.get("expiresAt").and_then(Value::as_str) {
        match crate::iso::parse_iso_ms(expires) {
            Some(e) if now_ms < e => {}
            _ => return PinnedGrantCheck::Expired,
        }
    }
    PinnedGrantCheck::Ok
}
