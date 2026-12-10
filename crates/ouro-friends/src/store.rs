//! `FriendStore` and the filesystem adapter. Layout and atomicity match the TypeScript
//! `FileFriendStore`: one pretty-printed JSON file per friend in `<dir>/<id>.json`, written to a
//! sibling temp file, fsynced, then renamed into place.

use crate::error::{FriendsError, Result};
use crate::iso::now_iso;
use crate::normalize::normalize_friend_record;
use crate::safe_id::is_safe_record_id;
use crate::types::FriendRecord;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

/// A record's `recordGeneration` the caller read; the write is refused unless it still matches.
#[derive(Debug, Clone, Copy, Default)]
pub struct PutOptions {
    pub expected_generation: Option<u64>,
}

pub trait FriendStore {
    fn get(&self, id: &str) -> Result<Option<FriendRecord>>;
    fn put(&self, id: &str, record: &FriendRecord, options: PutOptions) -> Result<()>;
    fn delete(&self, id: &str) -> Result<()>;
    fn find_by_external_id(
        &self,
        provider: &str,
        external_id: &str,
        tenant_id: Option<&str>,
    ) -> Result<Option<FriendRecord>>;
    /// `Ok(false)` only for a truly absent store; an unreadable one is an error, never "empty".
    fn has_any_friends(&self) -> Result<bool>;
    fn list_all(&self) -> Result<Vec<FriendRecord>>;
}

const MAX_NOTE_CHARS: usize = 256 * 1024;

/// Bounds a note value the way the TypeScript store does (counting UTF-16 code units).
pub fn cap_structured_record_string(value: &str) -> String {
    let units: Vec<u16> = value.encode_utf16().collect();
    if units.len() <= MAX_NOTE_CHARS {
        return value.to_string();
    }
    let marker = format!(
        "[truncated — event content exceeded {MAX_NOTE_CHARS} chars; original length {} chars]",
        units.len()
    );
    let marker_len = marker.encode_utf16().count();
    let remaining = MAX_NOTE_CHARS.saturating_sub(marker_len);
    let head = (remaining as f64 * 0.75).ceil() as usize;
    let tail = remaining.saturating_sub(head);
    let mut out = String::from_utf16_lossy(&units[..head]);
    out.push_str(&marker);
    if tail > 0 {
        out.push_str(&String::from_utf16_lossy(&units[units.len() - tail..]));
    }
    out
}

fn record_locks() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(Default::default)
}

fn lock_for(path: &Path) -> Arc<Mutex<()>> {
    let mut map = record_locks().lock().unwrap_or_else(|e| e.into_inner());
    map.entry(path.to_path_buf()).or_default().clone()
}

pub struct FileFriendStore {
    dir: PathBuf,
}

impl FileFriendStore {
    /// Opens (creating if needed) a friends directory. A symlinked directory is refused.
    pub fn new(path: impl AsRef<Path>) -> Result<FileFriendStore> {
        let absolute = std::path::absolute(path.as_ref())?;
        if let Ok(meta) = fs::symlink_metadata(&absolute) {
            if meta.file_type().is_symlink() {
                return Err(FriendsError::UnsafeDirectory(
                    "friends directory must not be a symbolic link".into(),
                ));
            }
        }
        fs::create_dir_all(&absolute)?;
        Ok(FileFriendStore {
            dir: fs::canonicalize(&absolute)?,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    /// Raw JSON of one record file. Absent and corrupt files read as `None`; any other I/O
    /// failure, and any symlink or non-regular file, is an error (fail closed).
    fn read_json(&self, path: &Path) -> Result<Option<Value>> {
        match fs::symlink_metadata(path) {
            Ok(meta) if !meta.file_type().is_file() => {
                return Err(FriendsError::UnsafeDirectory(
                    "friend record file is unsafe".into(),
                ))
            }
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        let text = match fs::read_to_string(path) {
            Ok(t) => t,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) if e.kind() == ErrorKind::InvalidData => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        Ok(serde_json::from_str::<Value>(&text)
            .ok()
            .filter(Value::is_object))
    }

    fn read_record(&self, path: &Path) -> Result<Option<FriendRecord>> {
        Ok(self
            .read_json(path)?
            .and_then(|raw| normalize_friend_record(&raw, &now_iso())))
    }

    fn json_entries(&self) -> Result<Option<Vec<PathBuf>>> {
        let dir = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let mut out = Vec::new();
        for entry in dir {
            let entry = entry?;
            if entry.file_name().to_string_lossy().ends_with(".json") {
                out.push(entry.path());
            }
        }
        out.sort();
        Ok(Some(out))
    }

    fn write_atomic(&self, target: &Path, record: &FriendRecord) -> Result<()> {
        let mut value = serde_json::to_value(record)?;
        if let Some(notes) = value.get_mut("notes").and_then(Value::as_object_mut) {
            for note in notes.values_mut() {
                if let Some(Value::String(s)) = note.get_mut("value") {
                    *s = cap_structured_record_string(s);
                }
            }
        }
        let body = serde_json::to_string_pretty(&value)?;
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
            fs::rename(&temp, target)?;
            Ok(())
        })();
        let _ = fs::remove_file(&temp);
        result?;
        self.sync_dir();
        Ok(())
    }

    fn sync_dir(&self) {
        if let Ok(dir) = fs::File::open(&self.dir) {
            let _ = dir.sync_all();
        }
    }
}

impl FriendStore for FileFriendStore {
    fn get(&self, id: &str) -> Result<Option<FriendRecord>> {
        // An empty id names nobody: it must not match a record whose name is empty.
        if id.is_empty() {
            return Ok(None);
        }
        if is_safe_record_id(id) {
            if let Some(record) = self.read_record(&self.file(id))? {
                return Ok(Some(record));
            }
        }
        // Not a file id: treat it as a name. Two friends of one name are ambiguous, so neither matches.
        let Some(entries) = self.json_entries()? else {
            return Ok(None);
        };
        let mut found: Option<FriendRecord> = None;
        for path in entries {
            let Some(record) = self.read_record(&path)? else {
                continue;
            };
            if record.name.to_lowercase() == id.to_lowercase() {
                if found.is_some() {
                    return Ok(None);
                }
                found = Some(record);
            }
        }
        Ok(found)
    }

    fn put(&self, id: &str, record: &FriendRecord, options: PutOptions) -> Result<()> {
        if !is_safe_record_id(id) || record.id != id {
            return Err(FriendsError::InvalidId("friend record id"));
        }
        let target = self.file(id);
        let lock = lock_for(&target);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let existing = self.read_json(&target)?;
        // A pre-generation record reads as generation 0, so its next write is 1.
        let stored: Option<u64> = existing.as_ref().map(|e| {
            e.get("recordGeneration")
                .and_then(Value::as_u64)
                .filter(|g| *g <= 9_007_199_254_740_991)
                .unwrap_or(0)
        });
        if let Some(expected) = options.expected_generation {
            if stored != Some(expected) {
                return Err(FriendsError::Stale { id: id.to_string() });
            }
        }
        let incarnation = existing
            .as_ref()
            .and_then(|e| e.get("recordIncarnation"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(crate::random_uuid);
        let mut next = record.clone();
        next.record_incarnation = Some(incarnation);
        next.record_generation = stored.map_or(0, |g| g + 1);
        // Round-trip through normalization so the file only ever holds current-shape data.
        let normalized = normalize_friend_record(&serde_json::to_value(&next)?, &now_iso())
            .ok_or(FriendsError::InvalidId("friend record"))?;
        self.write_atomic(&target, &normalized)
    }

    fn delete(&self, id: &str) -> Result<()> {
        if !is_safe_record_id(id) {
            return Err(FriendsError::InvalidId("friend record id"));
        }
        match fs::remove_file(self.file(id)) {
            Ok(()) => {
                self.sync_dir();
                Ok(())
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    fn find_by_external_id(
        &self,
        provider: &str,
        external_id: &str,
        tenant_id: Option<&str>,
    ) -> Result<Option<FriendRecord>> {
        let Some(entries) = self.json_entries()? else {
            return Ok(None);
        };
        let mut matches = Vec::new();
        for path in entries {
            let Some(record) = self.read_record(&path)? else {
                continue;
            };
            let hit = record.external_ids.iter().any(|e| {
                e.provider.as_str() == provider
                    && e.external_id == external_id
                    && (tenant_id.is_none() || e.tenant_id.as_deref() == tenant_id)
            });
            if hit {
                matches.push(record);
            }
        }
        if matches.len() > 1 {
            return Err(FriendsError::AmbiguousIdentity);
        }
        Ok(matches.pop())
    }

    fn has_any_friends(&self) -> Result<bool> {
        match fs::read_dir(&self.dir) {
            Ok(entries) => {
                for entry in entries {
                    if entry?.file_name().to_string_lossy().ends_with(".json") {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    fn list_all(&self) -> Result<Vec<FriendRecord>> {
        let Some(entries) = self.json_entries()? else {
            return Ok(vec![]);
        };
        let mut out = Vec::new();
        for path in entries {
            if let Some(record) = self.read_record(&path)? {
                out.push(record);
            }
        }
        Ok(out)
    }
}
