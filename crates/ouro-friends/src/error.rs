use std::fmt;

/// Every way a friends operation can fail. Fail-closed paths (unsafe ids, stale writes,
/// unreadable stores) are distinct variants so callers can branch on them.
#[derive(Debug)]
pub enum FriendsError {
    /// A record or grant id that is not a safe single path segment.
    InvalidId(&'static str),
    /// A compare-and-set write lost the race: the stored generation moved.
    Stale {
        id: String,
    },
    /// A grant scope outside the closed `ShareScope` set.
    InvalidScope,
    /// The friends directory is a symlink or otherwise unsafe.
    UnsafeDirectory(String),
    /// Two friends claim the same external identity.
    AmbiguousIdentity,
    /// A value outside a closed enum (trust level, admission state, ...).
    InvalidValue(String),
    Io(std::io::Error),
    Json(serde_json::Error),
}

impl fmt::Display for FriendsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FriendsError::InvalidId(what) => write!(f, "{what} is invalid"),
            FriendsError::Stale { .. } => write!(f, "friend record changed since it was read"),
            FriendsError::InvalidScope => write!(f, "grant scope is invalid"),
            FriendsError::UnsafeDirectory(why) => write!(f, "{why}"),
            FriendsError::AmbiguousIdentity => {
                write!(
                    f,
                    "external identity is ambiguously bound to multiple friends"
                )
            }
            FriendsError::InvalidValue(why) => write!(f, "{why}"),
            FriendsError::Io(e) => write!(f, "{e}"),
            FriendsError::Json(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for FriendsError {}

impl From<std::io::Error> for FriendsError {
    fn from(e: std::io::Error) -> Self {
        FriendsError::Io(e)
    }
}

impl From<serde_json::Error> for FriendsError {
    fn from(e: serde_json::Error) -> Self {
        FriendsError::Json(e)
    }
}

pub type Result<T> = std::result::Result<T, FriendsError>;
