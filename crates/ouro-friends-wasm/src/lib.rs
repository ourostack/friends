//! wasm-bindgen binding over the pure parts of the `ouro-friends` core: JCS, Ed25519 signing,
//! X25519 sealing, the signed-binding check, record normalization and the small policy
//! predicates. It performs no I/O and draws no randomness: callers pass keys, nonces and
//! ephemeral secrets in, so the same bytes in always give the same bytes out.
//!
//! Structured values cross the boundary as JSON text and results come back as JSON text; keys
//! are `Uint8Array`s. Every function is a thin wrapper over a function in `ouro-friends`.

use ouro_friends::a2a::binding::{
    check_envelope_binding, BindingOptions, BindingOutcome, SeenLedger,
};
use ouro_friends::a2a::envelope::{
    open_sealed_envelope as open_envelope, seal_envelope_with, FriendsKind, FromIdentity,
    OpenedEnvelope, SealRandomness, SealedEnvelope,
};
use ouro_friends::a2a::{jcs, seal, sign};
use ouro_friends::grants::{is_grant_effective, ShareGrant};
use ouro_friends::normalize::normalize_friend_record;
use ouro_friends::room_grants::{
    evaluate_room_scopes, is_grantable_room_scope, is_room_grant_effective, is_sealed_room_scope,
    EvaluateRoomScopesInput, ScopedRoomGrant,
};
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;

// rand_core pulls in getrandom for key generation this binding never does: callers pass every
// secret in. Refusing here keeps the module free of any host import and makes a stray call loud.
fn no_randomness(_buf: &mut [u8]) -> Result<(), getrandom::Error> {
    Err(getrandom::Error::UNSUPPORTED)
}
getrandom::register_custom_getrandom!(no_randomness);

fn parse(text: &str, what: &str) -> Result<Value, JsError> {
    serde_json::from_str(text).map_err(|e| JsError::new(&format!("{what}: invalid JSON ({e})")))
}

fn array32(bytes: &[u8], what: &str) -> Result<[u8; 32], JsError> {
    bytes
        .try_into()
        .map_err(|_| JsError::new(&format!("{what} must be 32 bytes")))
}

fn array24(bytes: &[u8], what: &str) -> Result<[u8; 24], JsError> {
    bytes
        .try_into()
        .map_err(|_| JsError::new(&format!("{what} must be 24 bytes")))
}

fn text(value: &Value) -> Result<String, JsError> {
    serde_json::to_string(value).map_err(|e| JsError::new(&e.to_string()))
}

/// RFC 8785 canonical JSON of a JSON document.
#[wasm_bindgen(js_name = jcsString)]
pub fn jcs_string(json: &str) -> Result<String, JsError> {
    Ok(jcs::jcs_string(&parse(json, "jcsString")?))
}

#[wasm_bindgen(js_name = ed25519PublicForSeed)]
pub fn ed25519_public_for_seed(seed: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(sign::public_key_for_seed(&array32(seed, "seed")?).to_vec())
}

#[wasm_bindgen(js_name = x25519PublicForSecret)]
pub fn x25519_public_for_secret(secret: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(seal::x25519_public_for(&array32(secret, "secret")?).to_vec())
}

/// Sign an envelope (its `proof`, if any, is excluded); returns the structured proof as JSON.
#[wasm_bindgen(js_name = signEnvelope)]
pub fn sign_envelope(
    envelope: &str,
    seed: &[u8],
    signer_did: &str,
    signer_key_id: &str,
) -> Result<String, JsError> {
    let proof = sign::sign_envelope(
        &parse(envelope, "signEnvelope")?,
        &array32(seed, "seed")?,
        signer_did,
        signer_key_id,
    );
    text(&proof.to_value())
}

/// Verify an envelope signature; `proof` is the proof object or its JSON string form, as JSON.
#[wasm_bindgen(js_name = verifyEnvelopeSignature)]
pub fn verify_envelope_signature(
    envelope: &str,
    proof: &str,
    signer_public: &[u8],
) -> Result<bool, JsError> {
    Ok(sign::verify_envelope_signature(
        &parse(envelope, "verifyEnvelopeSignature")?,
        &parse(proof, "verifyEnvelopeSignature proof")?,
        &array32(signer_public, "signer public key")?,
    ))
}

/// Sign-then-seal an envelope. `binding_id` is 22 base64url characters; the ephemeral secret and
/// nonce must be fresh per message. Returns the `{ v, sealed }` wire object as JSON.
#[wasm_bindgen(js_name = sealEnvelope)]
#[allow(clippy::too_many_arguments)]
pub fn seal_envelope(
    envelope: &str,
    friends_kind: &str,
    signer_did: &str,
    signer_key_id: &str,
    signer_seed: &[u8],
    recipient_did: &str,
    recipient_x25519_public: &[u8],
    binding_id: &str,
    ephemeral_secret: &[u8],
    nonce: &[u8],
) -> Result<String, JsError> {
    let kind = FriendsKind::parse(friends_kind)
        .ok_or_else(|| JsError::new("sealEnvelope: unknown friends kind"))?;
    let seed = array32(signer_seed, "signer seed")?;
    let sealed = seal_envelope_with(
        &parse(envelope, "sealEnvelope")?,
        kind,
        &FromIdentity {
            did: signer_did,
            key_id: signer_key_id,
            ed25519_seed: &seed,
        },
        recipient_did,
        &array32(recipient_x25519_public, "recipient public key")?,
        1,
        &SealRandomness {
            binding_id,
            ephemeral_secret: &array32(ephemeral_secret, "ephemeral secret")?,
            nonce: &array24(nonce, "nonce")?,
        },
    )
    .map_err(|e| JsError::new(&e))?;
    text(&sealed.to_value())
}

fn opened_to_value(opened: &OpenedEnvelope) -> Value {
    json!({
        "ok": true,
        "envelope": opened.envelope,
        "fromAgentId": opened.from_agent_id,
        "signerDid": opened.signer_did,
        "signerKeyId": opened.signer_key_id,
        "friendsKind": opened.friends_kind.as_str(),
    })
}

/// Open a sealed envelope. Never throws on bad input: failures are `{ ok: false, error }` with
/// the same error names as the TypeScript implementation.
#[wasm_bindgen(js_name = openSealedEnvelope)]
pub fn open_sealed_envelope(
    sealed: &str,
    recipient_did: &str,
    recipient_x25519_secret: &[u8],
    recipient_x25519_public: &[u8],
) -> Result<String, JsError> {
    let secret = array32(recipient_x25519_secret, "recipient secret key")?;
    let public = array32(recipient_x25519_public, "recipient public key")?;
    let Some(envelope) = serde_json::from_str::<Value>(sealed)
        .ok()
        .as_ref()
        .and_then(SealedEnvelope::from_value)
    else {
        return text(&json!({ "ok": false, "error": "unseal_failed" }));
    };
    text(
        &match open_envelope(&envelope, recipient_did, &secret, &public) {
            Ok(opened) => opened_to_value(&opened),
            Err(error) => json!({ "ok": false, "error": error.as_str() }),
        },
    )
}

/// Check an opened envelope's signed binding and freshness. `seen_keys` is a JSON array of
/// `mid:<sender>:<id>` keys already accepted; `options` is a JSON object with optional
/// `rejectUnboundEnvelopes`, `maxAgeMs`, `delegatedMaxAgeMs`, `maxFutureSkewMs`.
#[wasm_bindgen(js_name = checkEnvelopeBinding)]
pub fn check_binding(
    opened: &str,
    recipient_did: &str,
    seen_keys: &str,
    now_ms: f64,
    options: &str,
) -> Result<String, JsError> {
    let opened = parse(opened, "checkEnvelopeBinding opened")?;
    let kind = opened
        .get("friendsKind")
        .and_then(Value::as_str)
        .and_then(FriendsKind::parse)
        .ok_or_else(|| JsError::new("checkEnvelopeBinding: unknown friends kind"))?;
    let field = |name: &str| {
        opened
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let opened = OpenedEnvelope {
        envelope: opened.get("envelope").cloned().unwrap_or(Value::Null),
        from_agent_id: field("fromAgentId"),
        signer_did: field("signerDid"),
        signer_key_id: field("signerKeyId"),
        friends_kind: kind,
    };
    let mut ledger = SeenLedger::default();
    if let Value::Array(keys) = parse(seen_keys, "checkEnvelopeBinding seenKeys")? {
        for key in keys.iter().filter_map(Value::as_str) {
            ledger.mark_seen(key);
        }
    }
    let options = parse(options, "checkEnvelopeBinding options")?;
    let number = |name: &str| options.get(name).and_then(Value::as_f64);
    let binding_options = BindingOptions {
        reject_unbound_envelopes: options
            .get("rejectUnboundEnvelopes")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        max_age_ms: number("maxAgeMs"),
        delegated_max_age_ms: number("delegatedMaxAgeMs"),
        max_future_skew_ms: number("maxFutureSkewMs"),
    };
    let outcome = check_envelope_binding(&opened, recipient_did, &ledger, now_ms, &binding_options)
        .map_err(|e| JsError::new(&e))?;
    text(&match outcome {
        BindingOutcome::Accepted {
            bound,
            binding_id,
            seen_key,
        } => {
            let mut out = json!({ "ok": true, "bound": bound });
            if let (Some(id), Some(key)) = (binding_id, seen_key) {
                out["bindingId"] = Value::String(id);
                out["seenKey"] = Value::String(key);
            }
            out
        }
        BindingOutcome::Rejected(reason) => json!({ "ok": false, "reason": reason.as_str() }),
    })
}

/// Normalize a raw on-disk friend record the way `FileFriendStore` reads it. Returns the record
/// as JSON in on-disk key order, or `"null"` when the file names no readable record. `now` stamps
/// missing timestamps.
#[wasm_bindgen(js_name = normalizeFriendRecord)]
pub fn normalize_record(raw: &str, now: &str) -> Result<String, JsError> {
    match normalize_friend_record(&parse(raw, "normalizeFriendRecord")?, now) {
        Some(record) => Ok(record.to_pretty_json()),
        None => Ok("null".into()),
    }
}

/// The strict allowlist for a record or grant id used as a file name.
#[wasm_bindgen(js_name = isSafeRecordId)]
pub fn is_safe_record_id(id: &str) -> bool {
    ouro_friends::is_safe_record_id(id)
}

/// Whether a grant (JSON) consents at `now_ms`: unrevoked, and any expiry both valid and future.
/// A grant that does not parse, or has a scope outside the closed set, never consents.
#[wasm_bindgen(js_name = isGrantEffective)]
pub fn grant_effective(grant: &str, now_ms: f64) -> bool {
    serde_json::from_str::<ShareGrant>(grant).is_ok_and(|g| is_grant_effective(&g, now_ms as i64))
}

/// Whether `level` is one of the four trust levels.
#[wasm_bindgen(js_name = isTrustLevel)]
pub fn is_trust_level(level: &str) -> bool {
    level.parse::<ouro_friends::types::TrustLevel>().is_ok()
}

/// Whether `scope` is a valid, non-sealed scope that a scoped room grant may unlock.
#[wasm_bindgen(js_name = isGrantableRoomScope)]
pub fn wasm_is_grantable_room_scope(scope: &str) -> bool {
    is_grantable_room_scope(scope)
}

/// Whether `scope` names a structurally sealed domain (`private_1on1`, wildcards, tools, etc.).
#[wasm_bindgen(js_name = isSealedRoomScope)]
pub fn wasm_is_sealed_room_scope(scope: &str) -> bool {
    is_sealed_room_scope(scope)
}

/// Whether a scoped room grant (JSON) is structurally valid and currently active at `now_ms`.
#[wasm_bindgen(js_name = isRoomGrantEffective)]
pub fn wasm_is_room_grant_effective(grant: &str, now_ms: f64) -> bool {
    serde_json::from_str::<ScopedRoomGrant>(grant)
        .is_ok_and(|g| is_room_grant_effective(&g, now_ms as i64))
}

/// Evaluate effective read-only room scopes for a room and live roster. Takes a JSON
/// `EvaluateRoomScopesInput` and returns JSON `RoomScopeEvaluation`.
#[wasm_bindgen(js_name = evaluateRoomScopes)]
pub fn wasm_evaluate_room_scopes(input: &str) -> Result<String, JsError> {
    let parsed: EvaluateRoomScopesInput = serde_json::from_str(input)
        .map_err(|e| JsError::new(&format!("evaluateRoomScopes: invalid JSON ({e})")))?;
    let outcome = evaluate_room_scopes(&parsed);
    serde_json::to_string(&outcome).map_err(|e| JsError::new(&e.to_string()))
}
