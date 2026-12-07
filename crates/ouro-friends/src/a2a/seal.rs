//! E2E sealing: an ephemeral X25519 ECDH, a transcript-bound BLAKE2b key, and XChaCha20-Poly1305
//! whose associated data is the JCS bytes of `{recipientDid, v}`. A blob re-targeted to another
//! recipient fails at the AEAD tag.

use super::jcs::jcs_bytes;
use base64::{engine::general_purpose::STANDARD, Engine};
use blake2::{digest::consts::U32, Blake2b, Digest};
use chacha20poly1305::{aead::Aead, aead::Payload, KeyInit, XChaCha20Poly1305, XNonce};
use serde_json::json;
use x25519_dalek::{PublicKey, StaticSecret};

/// The opaque blob the relay carries; all fields base64 (standard, padded).
#[derive(Debug, Clone, PartialEq)]
pub struct SealedBlob {
    pub v: u32,
    pub e_pk: String,
    pub n: String,
    pub ct: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealOpenError(pub &'static str);

impl std::fmt::Display for SealOpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for SealOpenError {}

fn derive_key(shared: &[u8; 32], e_pk: &[u8], recipient_pub: &[u8]) -> [u8; 32] {
    let mut hasher = Blake2b::<U32>::new();
    hasher.update(shared);
    hasher.update(e_pk);
    hasher.update(recipient_pub);
    hasher.finalize().into()
}

fn associated_data(recipient_did: &str, v: u32) -> Vec<u8> {
    jcs_bytes(&json!({ "recipientDid": recipient_did, "v": v }))
}

/// X25519 `scalarmult` that refuses a low-order point (an all-zero shared secret), as libsodium does.
fn scalarmult(secret: &[u8; 32], public: &[u8; 32]) -> Option<[u8; 32]> {
    let shared = StaticSecret::from(*secret).diffie_hellman(&PublicKey::from(*public));
    shared.was_contributory().then(|| shared.to_bytes())
}

pub fn x25519_public_for(secret: &[u8; 32]) -> [u8; 32] {
    PublicKey::from(&StaticSecret::from(*secret)).to_bytes()
}

/// Seal with caller-supplied randomness: a fresh ephemeral X25519 secret and a fresh 24-byte
/// nonce per message. `seal_to` draws them from the OS; the WASM binding takes them from JS.
pub fn seal_to_with(
    plaintext: &[u8],
    recipient_public: &[u8; 32],
    recipient_did: &str,
    v: u32,
    ephemeral_secret: &[u8; 32],
    nonce: &[u8; 24],
) -> Result<SealedBlob, SealOpenError> {
    let e_pk = x25519_public_for(ephemeral_secret);
    let shared = scalarmult(ephemeral_secret, recipient_public)
        .ok_or(SealOpenError("seal: invalid recipient key"))?;
    let key = derive_key(&shared, &e_pk, recipient_public);
    let cipher = XChaCha20Poly1305::new((&key).into());
    let ct = cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad: &associated_data(recipient_did, v),
            },
        )
        .map_err(|_| SealOpenError("seal: encryption failed"))?;
    Ok(SealedBlob {
        v,
        e_pk: STANDARD.encode(e_pk),
        n: STANDARD.encode(nonce),
        ct: STANDARD.encode(ct),
    })
}

#[cfg(feature = "fs")]
pub fn seal_to(
    plaintext: &[u8],
    recipient_public: &[u8; 32],
    recipient_did: &str,
    v: u32,
) -> Result<SealedBlob, SealOpenError> {
    let mut secret = [0u8; 32];
    let mut nonce = [0u8; 24];
    getrandom::getrandom(&mut secret).map_err(|_| SealOpenError("seal: no randomness"))?;
    getrandom::getrandom(&mut nonce).map_err(|_| SealOpenError("seal: no randomness"))?;
    seal_to_with(
        plaintext,
        recipient_public,
        recipient_did,
        v,
        &secret,
        &nonce,
    )
}

/// Open a sealed blob. Every failure (bad base64, wrong key, tampered or re-targeted
/// ciphertext) collapses to one indistinguishable error.
pub fn open_sealed(
    blob: &SealedBlob,
    recipient_secret: &[u8; 32],
    recipient_public: &[u8; 32],
    recipient_did: &str,
) -> Result<Vec<u8>, SealOpenError> {
    let malformed = SealOpenError("seal: malformed base64 in sealed blob");
    let e_pk = STANDARD.decode(&blob.e_pk).map_err(|_| malformed.clone())?;
    let nonce = STANDARD.decode(&blob.n).map_err(|_| malformed.clone())?;
    let ct = STANDARD.decode(&blob.ct).map_err(|_| malformed)?;
    let failed =
        SealOpenError("seal: AEAD open failed (tampered, wrong recipient, or re-targeted)");
    let e_pk_array: [u8; 32] = e_pk.as_slice().try_into().map_err(|_| failed.clone())?;
    if nonce.len() != 24 {
        return Err(failed);
    }
    let shared = scalarmult(recipient_secret, &e_pk_array).ok_or_else(|| failed.clone())?;
    let key = derive_key(&shared, &e_pk, recipient_public);
    XChaCha20Poly1305::new((&key).into())
        .decrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &ct,
                aad: &associated_data(recipient_did, blob.v),
            },
        )
        .map_err(|_| failed)
}
