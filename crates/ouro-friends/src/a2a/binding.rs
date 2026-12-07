//! Receive-side checks on an opened envelope's signed `binding` and freshness, plus replay
//! detection through a seen ledger. Pure and side-effect free: the caller marks the returned
//! `seen_key` only after the signature has verified.

use super::envelope::OpenedEnvelope;
use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;

pub const DEFAULT_MAX_AGE_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
pub const DEFAULT_DELEGATED_MAX_AGE_MS: f64 = 10.0 * 60.0 * 1000.0;
pub const DEFAULT_MAX_FUTURE_SKEW_MS: f64 = 2.0 * 60.0 * 1000.0;

#[derive(Debug, Clone, Copy, Default)]
pub struct BindingOptions {
    pub reject_unbound_envelopes: bool,
    pub max_age_ms: Option<f64>,
    pub delegated_max_age_ms: Option<f64>,
    pub max_future_skew_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BindingRejection {
    MalformedBinding,
    SignedRecipientMismatch,
    SignedKindMismatch,
    StaleEnvelope,
    StaleDelegation,
    UnboundDelegation,
    StaleApprovalAnswer,
    UnboundApprovalAnswer,
    UnboundEnvelope,
    Replayed,
}

impl BindingRejection {
    pub fn as_str(&self) -> &'static str {
        match self {
            BindingRejection::MalformedBinding => "malformed_binding",
            BindingRejection::SignedRecipientMismatch => "signed_recipient_mismatch",
            BindingRejection::SignedKindMismatch => "signed_kind_mismatch",
            BindingRejection::StaleEnvelope => "stale_envelope",
            BindingRejection::StaleDelegation => "stale_delegation",
            BindingRejection::UnboundDelegation => "unbound_delegation",
            BindingRejection::StaleApprovalAnswer => "stale_approval_answer",
            BindingRejection::UnboundApprovalAnswer => "unbound_approval_answer",
            BindingRejection::UnboundEnvelope => "unbound_envelope",
            BindingRejection::Replayed => "replayed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BindingOutcome {
    Accepted {
        bound: bool,
        binding_id: Option<String>,
        seen_key: Option<String>,
    },
    Rejected(BindingRejection),
}

/// Replay ledger keyed by `mid:<senderDid>:<id>`.
#[derive(Debug, Default)]
pub struct SeenLedger(std::collections::HashSet<String>);

impl SeenLedger {
    pub fn is_seen(&self, key: &str) -> bool {
        self.0.contains(key)
    }

    pub fn mark_seen(&mut self, key: &str) {
        self.0.insert(key.to_string());
    }
}

#[derive(Clone, Copy)]
enum Marker {
    Delegation,
    ApprovalAnswer,
}

fn iso_with_zone() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$").unwrap()
    })
}

fn binding_id() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_-]{22}$").unwrap())
}

fn check_freshness(
    envelope: &Value,
    marker: Option<Marker>,
    now_ms: f64,
    options: &BindingOptions,
) -> Option<BindingRejection> {
    let reason = match marker {
        Some(Marker::Delegation) => BindingRejection::StaleDelegation,
        Some(Marker::ApprovalAnswer) => BindingRejection::StaleApprovalAnswer,
        None => BindingRejection::StaleEnvelope,
    };
    let issued_at = envelope
        .get("issuedAt")
        .and_then(Value::as_str)
        .filter(|s| iso_with_zone().is_match(s))
        .and_then(parse_zoned_ms);
    let Some(issued_at) = issued_at else {
        return Some(reason);
    };
    let max_age = if marker.is_some() {
        options
            .delegated_max_age_ms
            .unwrap_or(DEFAULT_DELEGATED_MAX_AGE_MS)
    } else {
        options.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS)
    };
    let max_future = options
        .max_future_skew_ms
        .unwrap_or(DEFAULT_MAX_FUTURE_SKEW_MS);
    if now_ms - issued_at > max_age || issued_at - now_ms > max_future {
        return Some(reason);
    }
    None
}

/// Epoch ms of a zoned ISO date-time with any number of fractional digits, matching `Date.parse`
/// (a day may run to 31, `24:00:00` is the end of the day), `None` when it names no instant.
fn parse_zoned_ms(text: &str) -> Option<f64> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$")
            .unwrap()
    });
    let c = re.captures(text)?;
    let n = |i: usize| -> i64 { c[i].parse().unwrap_or(-1) };
    let frac: String = c
        .get(7)
        .map_or("", |m| m.as_str())
        .chars()
        .take(3)
        .collect();
    let millis: i64 = format!("{frac:0<3}").parse().ok()?;
    let (y, mo, d, h, mi, s) = (n(1), n(2), n(3), n(4), n(5), n(6));
    let end_of_day = h == 24 && mi == 0 && s == 0 && millis == 0;
    if !(1..=12).contains(&mo)
        || !(1..=31).contains(&d)
        || (h > 23 && !end_of_day)
        || mi > 59
        || s > 59
    {
        return None;
    }
    let zone = &c[8];
    let offset = if zone == "Z" {
        0
    } else {
        let sign = if zone.starts_with('-') { -1 } else { 1 };
        let (oh, om): (i64, i64) = (zone[1..3].parse().ok()?, zone[4..6].parse().ok()?);
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3_600_000 + om * 60_000)
    };
    let ms = crate::iso::days_from_civil(y, mo, d) * 86_400_000
        + h * 3_600_000
        + mi * 60_000
        + s * 1000
        + millis;
    Some((ms - offset) as f64)
}

/// Check an opened envelope's binding and freshness against `recipient_did` and the ledger.
/// Errors (not rejections) are returned as `Err` for a non-finite `now_ms` or negative windows.
pub fn check_envelope_binding(
    opened: &OpenedEnvelope,
    recipient_did: &str,
    seen: &SeenLedger,
    now_ms: f64,
    options: &BindingOptions,
) -> Result<BindingOutcome, String> {
    if !now_ms.is_finite() {
        return Err("envelope binding: `now` must be a finite time".into());
    }
    for (name, value) in [
        ("maxAgeMs", options.max_age_ms),
        ("delegatedMaxAgeMs", options.delegated_max_age_ms),
        ("maxFutureSkewMs", options.max_future_skew_ms),
    ] {
        if value.is_some_and(|v| !v.is_finite() || v < 0.0) {
            return Err(format!(
                "envelope binding: `{name}` must be a finite, non-negative number"
            ));
        }
    }
    use BindingOutcome::{Accepted, Rejected};
    use BindingRejection::*;
    let envelope = &opened.envelope;
    let marker = if envelope.get("onBehalfOf").is_some() {
        Some(Marker::Delegation)
    } else if envelope.get("approvalAnswer").is_some() {
        Some(Marker::ApprovalAnswer)
    } else {
        None
    };
    let Some(binding) = envelope.get("binding") else {
        match marker {
            Some(Marker::Delegation) => return Ok(Rejected(UnboundDelegation)),
            Some(Marker::ApprovalAnswer) => return Ok(Rejected(UnboundApprovalAnswer)),
            None => {}
        }
        if options.reject_unbound_envelopes {
            return Ok(Rejected(UnboundEnvelope));
        }
        return Ok(match check_freshness(envelope, marker, now_ms, options) {
            Some(r) => Rejected(r),
            None => Accepted {
                bound: false,
                binding_id: None,
                seen_key: None,
            },
        });
    };
    let Some(b) = binding.as_object() else {
        return Ok(Rejected(MalformedBinding));
    };
    let mut keys: Vec<&str> = b.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != ["id", "kind", "to"] {
        return Ok(Rejected(MalformedBinding));
    }
    let (Some(to), Some(kind), Some(id)) = (
        b.get("to").and_then(Value::as_str),
        b.get("kind").and_then(Value::as_str),
        b.get("id").and_then(Value::as_str),
    ) else {
        return Ok(Rejected(MalformedBinding));
    };
    if !binding_id().is_match(id) {
        return Ok(Rejected(MalformedBinding));
    }
    if to != recipient_did {
        return Ok(Rejected(SignedRecipientMismatch));
    }
    if kind != opened.friends_kind.as_str() {
        return Ok(Rejected(SignedKindMismatch));
    }
    if envelope.get("approvalAnswer").is_some()
        && opened.friends_kind != super::envelope::FriendsKind::Message
    {
        return Ok(Rejected(MalformedBinding));
    }
    if let Some(stale) = check_freshness(envelope, marker, now_ms, options) {
        return Ok(Rejected(stale));
    }
    let key = format!("mid:{}:{id}", opened.from_agent_id);
    if seen.is_seen(&key) {
        return Ok(Rejected(Replayed));
    }
    Ok(Accepted {
        bound: true,
        binding_id: Some(id.to_string()),
        seen_key: Some(key),
    })
}
