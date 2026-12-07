//! Ed25519 detached signatures over the JCS bytes of an envelope with `proof` excluded.

use super::jcs::jcs_bytes;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde_json::{json, Value};

/// The structured proof carried (as JSON text) in the envelope's `proof` slot.
#[derive(Debug, Clone, PartialEq)]
pub struct StructuredProof {
    pub sig: String,
    pub signer_did: String,
    pub signer_key_id: String,
}

impl StructuredProof {
    /// Field order is the wire order: alg, sig, signerDid, signerKeyId, canon.
    pub fn to_value(&self) -> Value {
        json!({
            "alg": "EdDSA",
            "sig": self.sig,
            "signerDid": self.signer_did,
            "signerKeyId": self.signer_key_id,
            "canon": "JCS",
        })
    }

    pub fn serialize(&self) -> String {
        serde_json::to_string(&self.to_value()).expect("proof serializes")
    }
}

fn without_proof(envelope: &Value) -> Value {
    match envelope {
        Value::Object(map) => {
            let mut rest = map.clone();
            rest.shift_remove("proof");
            Value::Object(rest)
        }
        other => other.clone(),
    }
}

/// Sign an envelope. `seed` is the 32-byte Ed25519 private seed (the first half of a libsodium secret key).
pub fn sign_envelope(
    envelope: &Value,
    seed: &[u8; 32],
    signer_did: &str,
    signer_key_id: &str,
) -> StructuredProof {
    let key = SigningKey::from_bytes(seed);
    let signature = key.sign(&jcs_bytes(&without_proof(envelope)));
    StructuredProof {
        sig: STANDARD.encode(signature.to_bytes()),
        signer_did: signer_did.to_string(),
        signer_key_id: signer_key_id.to_string(),
    }
}

/// The proof as the `proof` slot holds it: a JSON string, or an already-parsed object.
fn proof_object(proof: &Value) -> Option<Value> {
    match proof {
        Value::String(text) => serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object),
        Value::Object(_) => Some(proof.clone()),
        _ => None,
    }
}

/// Verify an envelope's signature. `false` (never an error) for a malformed proof, a wrong
/// `alg`/`canon`, missing fields, bad base64, a wrong-length signature, or a bad signature.
pub fn verify_envelope_signature(
    envelope: &Value,
    proof: &Value,
    signer_public: &[u8; 32],
) -> bool {
    let Some(p) = proof_object(proof) else {
        return false;
    };
    if p.get("alg").and_then(Value::as_str) != Some("EdDSA")
        || p.get("canon").and_then(Value::as_str) != Some("JCS")
    {
        return false;
    }
    let (Some(sig), Some(_), Some(_)) = (
        p.get("sig").and_then(Value::as_str),
        p.get("signerDid").and_then(Value::as_str),
        p.get("signerKeyId").and_then(Value::as_str),
    ) else {
        return false;
    };
    let Ok(sig_bytes) = STANDARD.decode(sig) else {
        return false;
    };
    let Ok(sig_array) = <[u8; 64]>::try_from(sig_bytes.as_slice()) else {
        return false;
    };
    let Ok(key) = VerifyingKey::from_bytes(signer_public) else {
        return false;
    };
    key.verify(
        &jcs_bytes(&without_proof(envelope)),
        &Signature::from_bytes(&sig_array),
    )
    .is_ok()
}

/// The Ed25519 public key for a 32-byte seed.
pub fn public_key_for_seed(seed: &[u8; 32]) -> [u8; 32] {
    SigningKey::from_bytes(seed).verifying_key().to_bytes()
}
