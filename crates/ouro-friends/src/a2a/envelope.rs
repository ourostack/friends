//! Sign-then-seal: the plaintext envelope gets a signed `binding` (recipient, kind, message id),
//! is signed, then the whole signed bundle is sealed to the recipient. The signature and the
//! friends kind travel INSIDE the ciphertext; the relay sees nothing but the version.

use super::seal::{open_sealed, seal_to_with, SealedBlob};
use super::sign::sign_envelope;
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FriendsKind {
    ProfileShare,
    MissionShare,
    Coordination,
    Message,
}

impl FriendsKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FriendsKind::ProfileShare => "profile_share",
            FriendsKind::MissionShare => "mission_share",
            FriendsKind::Coordination => "coordination",
            FriendsKind::Message => "message",
        }
    }

    pub fn parse(text: &str) -> Option<FriendsKind> {
        Some(match text {
            "profile_share" => FriendsKind::ProfileShare,
            "mission_share" => FriendsKind::MissionShare,
            "coordination" => FriendsKind::Coordination,
            "message" => FriendsKind::Message,
            _ => return None,
        })
    }
}

/// The signer's identity material.
pub struct FromIdentity<'a> {
    pub did: &'a str,
    pub key_id: &'a str,
    pub ed25519_seed: &'a [u8; 32],
}

/// The on-the-wire envelope.
#[derive(Debug, Clone, PartialEq)]
pub struct SealedEnvelope {
    pub v: u32,
    pub sealed: SealedBlob,
}

impl SealedEnvelope {
    pub fn to_value(&self) -> Value {
        json!({
            "v": self.v,
            "sealed": { "v": self.sealed.v, "ePk": self.sealed.e_pk, "n": self.sealed.n, "ct": self.sealed.ct },
        })
    }

    pub fn from_value(value: &Value) -> Option<SealedEnvelope> {
        let sealed = value.get("sealed")?;
        let text = |k: &str| sealed.get(k).and_then(Value::as_str).map(str::to_string);
        Some(SealedEnvelope {
            v: u32::try_from(value.get("v")?.as_u64()?).ok()?,
            sealed: SealedBlob {
                v: u32::try_from(sealed.get("v")?.as_u64()?).ok()?,
                e_pk: text("ePk")?,
                n: text("n")?,
                ct: text("ct")?,
            },
        })
    }
}

/// Everything `seal_envelope` needs that would otherwise be random.
pub struct SealRandomness<'a> {
    /// 22-char base64url (16 random bytes): the per-message id used for replay dedup.
    pub binding_id: &'a str,
    pub ephemeral_secret: &'a [u8; 32],
    pub nonce: &'a [u8; 24],
}

/// Sign-then-seal. `Err` when the envelope already uses the reserved `binding` field, is not an
/// object, or the recipient key is unusable.
pub fn seal_envelope_with(
    envelope: &Value,
    kind: FriendsKind,
    from: &FromIdentity,
    recipient_did: &str,
    recipient_x25519_public: &[u8; 32],
    v: u32,
    random: &SealRandomness,
) -> Result<SealedEnvelope, String> {
    let Value::Object(fields) = envelope else {
        return Err("sealEnvelope: envelope must be an object".into());
    };
    if fields.contains_key("binding") {
        return Err("sealEnvelope: `binding` is a reserved envelope field".into());
    }
    let mut bound = fields.clone();
    bound.insert(
        "binding".into(),
        json!({ "to": recipient_did, "kind": kind.as_str(), "id": random.binding_id }),
    );
    let bound = Value::Object(bound);
    let proof = sign_envelope(&bound, from.ed25519_seed, from.did, from.key_id);
    let mut with_proof = bound.as_object().cloned().unwrap_or_default();
    with_proof.insert("proof".into(), Value::String(proof.serialize()));

    let mut plaintext = Map::new();
    plaintext.insert("envelope".into(), Value::Object(with_proof));
    plaintext.insert("signature".into(), Value::String(proof.sig.clone()));
    plaintext.insert("signerDid".into(), Value::String(proof.signer_did.clone()));
    plaintext.insert(
        "signerKeyId".into(),
        Value::String(proof.signer_key_id.clone()),
    );
    plaintext.insert("recipient".into(), Value::String(recipient_did.into()));
    plaintext.insert("v".into(), Value::from(v));
    plaintext.insert("friendsKind".into(), Value::String(kind.as_str().into()));
    let bytes = serde_json::to_vec(&Value::Object(plaintext)).map_err(|e| e.to_string())?;

    let sealed = seal_to_with(
        &bytes,
        recipient_x25519_public,
        recipient_did,
        v,
        random.ephemeral_secret,
        random.nonce,
    )
    .map_err(|e| e.to_string())?;
    Ok(SealedEnvelope { v, sealed })
}

#[cfg(feature = "fs")]
pub fn seal_envelope(
    envelope: &Value,
    kind: FriendsKind,
    from: &FromIdentity,
    recipient_did: &str,
    recipient_x25519_public: &[u8; 32],
) -> Result<SealedEnvelope, String> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let mut id = [0u8; 16];
    let mut secret = [0u8; 32];
    let mut nonce = [0u8; 24];
    for buf in [&mut id[..], &mut secret[..], &mut nonce[..]] {
        getrandom::getrandom(buf).map_err(|e| e.to_string())?;
    }
    let binding_id = URL_SAFE_NO_PAD.encode(id);
    seal_envelope_with(
        envelope,
        kind,
        from,
        recipient_did,
        recipient_x25519_public,
        1,
        &SealRandomness {
            binding_id: &binding_id,
            ephemeral_secret: &secret,
            nonce: &nonce,
        },
    )
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenedEnvelope {
    pub envelope: Value,
    pub from_agent_id: String,
    pub signer_did: String,
    pub signer_key_id: String,
    pub friends_kind: FriendsKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenError {
    UnsealFailed,
    MalformedPlaintext,
    RecipientMismatch,
}

impl OpenError {
    pub fn as_str(self) -> &'static str {
        match self {
            OpenError::UnsealFailed => "unseal_failed",
            OpenError::MalformedPlaintext => "malformed_plaintext",
            OpenError::RecipientMismatch => "recipient_mismatch",
        }
    }
}

/// Open a sealed envelope. Does NOT verify the signature: the caller resolves and pins the
/// signer's DID first, then verifies, so there is a single authentication gate.
pub fn open_sealed_envelope(
    sealed: &SealedEnvelope,
    recipient_did: &str,
    x25519_secret: &[u8; 32],
    x25519_public: &[u8; 32],
) -> Result<OpenedEnvelope, OpenError> {
    let bytes = open_sealed(&sealed.sealed, x25519_secret, x25519_public, recipient_did)
        .map_err(|_| OpenError::UnsealFailed)?;
    let parsed: Value =
        serde_json::from_slice(&bytes).map_err(|_| OpenError::MalformedPlaintext)?;
    let plain = parsed.as_object().ok_or(OpenError::MalformedPlaintext)?;
    let envelope = plain
        .get("envelope")
        .filter(|e| e.is_object())
        .ok_or(OpenError::MalformedPlaintext)?;
    let kind_text = plain
        .get("friendsKind")
        .and_then(Value::as_str)
        .ok_or(OpenError::MalformedPlaintext)?;
    let signer_did = plain
        .get("signerDid")
        .and_then(Value::as_str)
        .ok_or(OpenError::MalformedPlaintext)?;
    let friends_kind = FriendsKind::parse(kind_text).ok_or(OpenError::MalformedPlaintext)?;
    if plain.get("recipient").and_then(Value::as_str) != Some(recipient_did) {
        return Err(OpenError::RecipientMismatch);
    }
    Ok(OpenedEnvelope {
        envelope: envelope.clone(),
        from_agent_id: envelope
            .get("fromAgentId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        signer_did: signer_did.to_string(),
        signer_key_id: plain
            .get("signerKeyId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        friends_kind,
    })
}
