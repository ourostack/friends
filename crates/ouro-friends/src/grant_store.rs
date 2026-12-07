//! `FileGrantStore`: one atomically written JSON file per grant in `<friendsDir>/_grants/`.

use crate::error::{FriendsError, Result};
use crate::grants::{GrantStore, ShareGrant};
use crate::iso::now_iso;
use crate::safe_id::is_safe_record_id;
use crate::types::ShareScope;
use serde_json::Value;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

pub struct FileGrantStore {
    dir: PathBuf,
}

fn scalar_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

impl FileGrantStore {
    pub fn new(path: impl AsRef<Path>) -> Result<FileGrantStore> {
        fs::create_dir_all(path.as_ref())?;
        Ok(FileGrantStore {
            dir: path.as_ref().to_path_buf(),
        })
    }

    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn read_json(&self, path: &Path) -> Option<Value> {
        let text = fs::read_to_string(path).ok()?;
        serde_json::from_str::<Value>(&text)
            .ok()
            .filter(Value::is_object)
    }

    /// A current grant from what is on disk, named by its file; `None` when its scope is not
    /// one friends knows. Reads both the current `subjectKey` and the legacy `subjectFriendId`.
    /// Damage reads as less consent, never more.
    fn normalize(raw: &Value, id: &str) -> Option<ShareGrant> {
        let m = raw.as_object()?;
        let scope: ShareScope = m.get("scope")?.as_str()?.parse().ok()?;
        let text = |k: &str| m.get(k).and_then(Value::as_str).map(str::to_string);
        Some(ShareGrant {
            id: id.to_string(),
            subject_key: text("subjectKey")
                .or_else(|| text("subjectFriendId"))
                .unwrap_or_default(),
            recipient_agent_id: text("recipientAgentId").unwrap_or_default(),
            scope,
            granted_at: text("grantedAt").unwrap_or_else(now_iso),
            expires_at: m.get("expiresAt").map(scalar_text),
            revoked_at: m.get("revokedAt").map(scalar_text),
        })
    }
}

impl GrantStore for FileGrantStore {
    fn get(&self, id: &str) -> Result<Option<ShareGrant>> {
        if !is_safe_record_id(id) {
            return Ok(None);
        }
        Ok(self
            .read_json(&self.file(id))
            .and_then(|raw| Self::normalize(&raw, id)))
    }

    fn put(&self, id: &str, grant: &ShareGrant) -> Result<()> {
        if !is_safe_record_id(id) {
            return Err(FriendsError::InvalidId("grant id"));
        }
        let mut stored = grant.clone();
        stored.id = id.to_string();
        let body = serde_json::to_string_pretty(&stored)?;
        let target = self.file(id);
        let temp = PathBuf::from(format!("{}.{}.tmp", target.display(), crate::random_uuid()));
        let result = (|| -> Result<()> {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&temp)?;
            file.write_all(body.as_bytes())?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &target)?;
            Ok(())
        })();
        let _ = fs::remove_file(&temp);
        result
    }

    fn delete(&self, id: &str) -> Result<()> {
        if !is_safe_record_id(id) {
            return Err(FriendsError::InvalidId("grant id"));
        }
        match fs::remove_file(self.file(id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    fn list_all(&self) -> Result<Vec<ShareGrant>> {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Ok(vec![]);
        };
        let mut names: Vec<String> = entries
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut out = Vec::new();
        for name in names {
            let Some(id) = name.strip_suffix(".json") else {
                continue;
            };
            if !is_safe_record_id(id) {
                continue;
            }
            if let Some(grant) = self
                .read_json(&self.dir.join(&name))
                .and_then(|raw| Self::normalize(&raw, id))
            {
                out.push(grant);
            }
        }
        Ok(out)
    }
}

pub struct GrantShareInput {
    pub subject_key: String,
    pub recipient_agent_id: String,
    pub scope: ShareScope,
    pub expires_at: Option<String>,
}

/// Mint and persist an explicit share grant.
pub fn grant_share(grants: &dyn GrantStore, input: GrantShareInput) -> Result<ShareGrant> {
    let grant = ShareGrant {
        id: crate::random_uuid(),
        subject_key: input.subject_key,
        recipient_agent_id: input.recipient_agent_id,
        scope: input.scope,
        granted_at: now_iso(),
        expires_at: input.expires_at,
        revoked_at: None,
    };
    grants.put(&grant.id, &grant)?;
    Ok(grant)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevokeStatus {
    Revoked,
    NotFound,
    Noop,
    Invalid,
}

/// Revoke by tombstone (`revokedAt`), so the audit trail survives. Re-revoking is a noop.
pub fn revoke_share(
    grants: &dyn GrantStore,
    grant_id: &str,
) -> Result<(RevokeStatus, Option<ShareGrant>)> {
    if !is_safe_record_id(grant_id) {
        return Ok((RevokeStatus::Invalid, None));
    }
    let Some(grant) = grants.get(grant_id)? else {
        return Ok((RevokeStatus::NotFound, None));
    };
    if grant.revoked_at.is_some() {
        return Ok((RevokeStatus::Noop, Some(grant)));
    }
    let mut revoked = grant;
    revoked.id = grant_id.to_string();
    revoked.revoked_at = Some(now_iso());
    grants.put(grant_id, &revoked)?;
    Ok((RevokeStatus::Revoked, Some(revoked)))
}
