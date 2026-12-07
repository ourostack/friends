//! Share grants: the model, the effectiveness rule and the `GrantStore` trait.

use crate::error::Result;
use crate::iso::{is_iso_date, parse_iso_ms};
use crate::types::ShareScope;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// An explicit, auditable, revocable consent record. `expires_at` and `revoked_at` stay text so
/// a damaged value is still visible to `is_grant_effective`, which refuses it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareGrant {
    pub id: String,
    pub subject_key: String,
    pub recipient_agent_id: String,
    pub scope: ShareScope,
    pub granted_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<String>,
}

/// Whether a grant currently consents: not revoked (any `revoked_at` at all revokes) and not
/// past an expiry. An expiry that is not a real ISO date counts as expired.
pub fn is_grant_effective(grant: &ShareGrant, now_ms: i64) -> bool {
    if grant.revoked_at.is_some() {
        return false;
    }
    match &grant.expires_at {
        Some(expires) => is_iso_date(expires) && parse_iso_ms(expires).is_some_and(|e| e > now_ms),
        None => true,
    }
}

pub trait GrantStore {
    fn get(&self, id: &str) -> Result<Option<ShareGrant>>;
    fn put(&self, id: &str, grant: &ShareGrant) -> Result<()>;
    fn delete(&self, id: &str) -> Result<()>;
    fn list_all(&self) -> Result<Vec<ShareGrant>>;
}

/// `<friendsDir>/_grants`.
pub fn grants_dir_for(friends_dir: &Path) -> PathBuf {
    friends_dir.join("_grants")
}
