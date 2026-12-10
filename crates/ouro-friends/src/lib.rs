//! Canonical Rust core of the friends substrate.
//!
//! * [`types`] / [`normalize`]: the `FriendRecord` data model and its read-side normalization.
//! * [`store`] / [`grants`] (feature `fs`): `FileFriendStore` and `FileGrantStore`, writing the same
//!   `.ouro/friends/` JSON the TypeScript package reads and writes.
//! * [`resolver`], [`mutations`], [`consent`], [`delegation`]: resolution, trust/access/note/token
//!   mutations, consent policies and pinned delegation grants.
//! * [`a2a`]: JCS, Ed25519 signing, X25519 sealing and sealed envelopes, byte-compatible with the
//!   TypeScript `a2a-client`.
//!
//! The crypto, model and normalization layers compile without the `fs` feature so the WASM
//! binding can reuse them.

pub mod a2a;
mod error;
pub mod identity;
pub mod iso;
pub mod normalize;
pub mod safe_id;
pub mod types;

pub mod consent;
pub mod delegation;
pub mod grants;
pub mod room_grants;

#[cfg(feature = "fs")]
pub mod grant_store;
#[cfg(feature = "fs")]
pub mod mutations;
#[cfg(feature = "fs")]
pub mod resolver;
#[cfg(feature = "fs")]
pub mod room_grant_store;
#[cfg(feature = "fs")]
pub mod store;

pub use error::{FriendsError, Result};
pub use safe_id::is_safe_record_id;

#[cfg(feature = "fs")]
pub(crate) fn random_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}
