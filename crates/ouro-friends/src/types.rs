//! The friends data model. Serialization reproduces the TypeScript package's `.ouro/friends/`
//! JSON byte for byte: same field names, same key order, absent optionals omitted.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

macro_rules! closed_enum {
    ($(#[$m:meta])* $name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        $(#[$m])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        pub enum $name { $(#[serde(rename = $text)] $variant),+ }

        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$variant),+];

            pub fn as_str(self) -> &'static str {
                match self { $($name::$variant => $text),+ }
            }
        }

        impl std::str::FromStr for $name {
            type Err = crate::FriendsError;
            /// Strict: only the exact wire spelling parses.
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                match s {
                    $($text => Ok($name::$variant),)+
                    other => Err(crate::FriendsError::InvalidValue(
                        format!("unrecognized {} '{}'", stringify!($name), other),
                    )),
                }
            }
        }
    };
}

closed_enum!(TrustLevel {
    Family => "family",
    Friend => "friend",
    Acquaintance => "acquaintance",
    Stranger => "stranger",
});

impl TrustLevel {
    pub fn rank(self) -> u8 {
        match self {
            TrustLevel::Stranger => 1,
            TrustLevel::Acquaintance => 2,
            TrustLevel::Friend => 3,
            TrustLevel::Family => 4,
        }
    }

    /// The legacy coarse predicate: family and friend pass.
    pub fn is_trusted(self) -> bool {
        matches!(self, TrustLevel::Family | TrustLevel::Friend)
    }
}

closed_enum!(AdmissionState {
    Unverified => "unverified",
    Active => "active",
    Revoked => "revoked",
});

closed_enum!(InitiativePolicy {
    None => "none",
    ReactiveOnly => "reactive_only",
    RequestFollowUpOnly => "request_follow_up_only",
    Proactive => "proactive",
});

closed_enum!(IdentityProvider {
    Aad => "aad",
    Local => "local",
    TeamsConversation => "teams-conversation",
    ImessageHandle => "imessage-handle",
    EmailAddress => "email-address",
    A2aAgent => "a2a-agent",
    TelegramUser => "telegram-user",
    Github => "github",
});

closed_enum!(ShareScope {
    Name => "name",
    Identity => "identity",
    NotesSafe => "notes:safe",
    NotesAll => "notes:all",
    Outcomes => "outcomes",
    Mission => "mission",
    Coordinate => "coordinate",
});

impl ShareScope {
    /// Identity-only scopes expose the join key, never note content.
    pub fn is_identity_scope(self) -> bool {
        matches!(
            self,
            ShareScope::Name | ShareScope::Identity | ShareScope::Coordinate
        )
    }
}

closed_enum!(Kind {
    Human => "human",
    Agent => "agent",
});

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalId {
    pub provider: IdentityProvider,
    pub external_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    pub linked_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FriendConnection {
    pub name: String,
    pub relationship: String,
}

/// An agent that asserted a fact.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAttribution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub value: String,
    pub saved_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shareable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedExternalId {
    pub provider: IdentityProvider,
    pub external_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    pub asserted_by: AgentAttribution,
    pub imported_at: String,
}

/// How a record got its trust level. `Owner` and `Direct` were chosen by somebody; the rest
/// are defaults nobody chose.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustSourceHow {
    Owner,
    Direct,
    SharedGroup,
    Vouched,
    FirstContact,
    MachineOwner,
    AccountRoster,
    OwnAgent,
}

/// Who set a record's trust level, when and how. It only speaks for `level`: a record that now
/// holds another level has no known source.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustSource {
    pub level: TrustLevel,
    pub how: TrustSourceHow,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// What the owner said. For the owner and the agent: never shown to the person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub words: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

impl TrustSource {
    pub fn new(level: TrustLevel, how: TrustSourceHow, at: &str) -> TrustSource {
        TrustSource {
            level,
            how,
            at: at.to_string(),
            by: None,
            words: None,
            from: None,
        }
    }

    pub fn is_chosen(&self) -> bool {
        matches!(self.how, TrustSourceHow::Owner | TrustSourceHow::Direct)
    }
}

/// Why and when a record's trust was reset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustReset {
    pub at: String,
    pub reason: TrustResetReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_did: Option<String>,
    pub previous_trust: TrustLevel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustResetReason {
    DidChanged,
    DidAdopted,
}

/// The only delegation grant a friend record may carry. Record of intent, never authority.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationGrant {
    pub scope: DelegationScope,
    pub granted_at: String,
    pub source: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DelegationScope {
    #[serde(rename = "principal_commands")]
    PrincipalCommands,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RelationshipPolicyPreference {
    pub value: Value,
    pub provenance: String,
    pub version: u64,
    pub source: String,
    #[serde(default, rename = "expiresAt", skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipPolicy {
    pub schema_version: u8,
    pub version: u64,
    pub preferences: Map<String, Value>,
}

impl Default for RelationshipPolicy {
    fn default() -> Self {
        RelationshipPolicy {
            schema_version: 1,
            version: 0,
            preferences: Map::new(),
        }
    }
}

/// The durable identity home of an agent peer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentIdentity {
    pub did: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RelayCoords {
    pub url: String,
    pub handle: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<RelayCoords>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub did: Option<String>,
}

impl A2aMeta {
    fn is_empty(&self) -> bool {
        self.card_url.is_none()
            && self.endpoint_url.is_none()
            && self.agent_id.is_none()
            && self.protocol_version.is_none()
            && self.relay.is_none()
            && self.did.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxCoords {
    pub repo: String,
    pub self_outbox_agent_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMeta {
    pub bundle_name: String,
    pub familiarity: Number,
    pub shared_missions: Vec<Value>,
    pub outcomes: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<AgentIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub a2a: Option<A2aMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mailbox: Option<MailboxCoords>,
}

/// The single merged record for a person or agent the substrate knows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendRecord {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_incarnation: Option<String>,
    pub record_generation: u64,
    pub name: String,
    pub role: String,
    pub trust_level: TrustLevel,
    pub admission_state: AdmissionState,
    pub initiative_policy: InitiativePolicy,
    pub relationship_policy: RelationshipPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability_profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_grant: Option<DelegationGrant>,
    pub connections: Vec<FriendConnection>,
    pub external_ids: Vec<ExternalId>,
    pub tenant_memberships: Vec<String>,
    pub tool_preferences: Map<String, Value>,
    pub notes: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_notes: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_external_ids: Option<Vec<ImportedExternalId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_outcomes: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_reset: Option<TrustReset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_source: Option<TrustSource>,
    pub total_tokens: Number,
    pub created_at: String,
    pub updated_at: String,
    pub schema_version: Number,
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_meta: Option<AgentMeta>,
}

impl FriendRecord {
    /// A fresh human record with every optional field at its default.
    pub fn new(id: &str, name: &str, now: &str) -> FriendRecord {
        FriendRecord {
            id: id.to_string(),
            record_incarnation: None,
            record_generation: 0,
            name: name.to_string(),
            role: "friend".into(),
            trust_level: TrustLevel::Friend,
            admission_state: AdmissionState::Unverified,
            initiative_policy: InitiativePolicy::None,
            relationship_policy: RelationshipPolicy::default(),
            capability_profile_id: None,
            delegation_grant: None,
            connections: vec![],
            external_ids: vec![],
            tenant_memberships: vec![],
            tool_preferences: Map::new(),
            notes: Map::new(),
            imported_notes: None,
            imported_external_ids: None,
            imported_outcomes: None,
            trust_reset: None,
            trust_source: None,
            total_tokens: Number::from(0),
            created_at: now.to_string(),
            updated_at: now.to_string(),
            schema_version: Number::from(1),
            kind: Kind::Human,
            agent_meta: None,
        }
    }

    pub fn to_pretty_json(&self) -> String {
        serde_json::to_string_pretty(self).expect("friend record always serializes")
    }
}

pub(crate) fn a2a_is_empty(a: &A2aMeta) -> bool {
    a.is_empty()
}
