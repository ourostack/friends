use crate::types::AgentMeta;

/// An agent's durable identity regardless of which on-disk shape carried it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ResolvedAgentIdentity {
    pub did: Option<String>,
    pub pinned_key: Option<String>,
    pub handle: Option<String>,
    pub pinned_at: Option<String>,
}

/// Read an agent's identity, preferring `identity` and lifting the legacy `a2a.did` on a miss.
/// An empty DID is never an identity.
pub fn resolve_agent_identity(meta: Option<&AgentMeta>) -> ResolvedAgentIdentity {
    let Some(meta) = meta else {
        return ResolvedAgentIdentity::default();
    };
    if let Some(id) = &meta.identity {
        return ResolvedAgentIdentity {
            did: (!id.did.is_empty()).then(|| id.did.clone()),
            pinned_key: id.pinned_key.clone(),
            handle: id.handle.clone(),
            pinned_at: id.pinned_at.clone(),
        };
    }
    match meta
        .a2a
        .as_ref()
        .and_then(|a| a.did.as_ref())
        .filter(|d| !d.is_empty())
    {
        Some(did) => ResolvedAgentIdentity {
            did: Some(did.clone()),
            ..Default::default()
        },
        None => ResolvedAgentIdentity::default(),
    }
}

/// Backfill `identity.did` from `a2a.did` when the durable home is absent; never clobbers.
pub fn with_migrated_identity(meta: Option<AgentMeta>) -> Option<AgentMeta> {
    let mut meta = meta?;
    if meta.identity.is_some() {
        return Some(meta);
    }
    if let Some(did) = meta
        .a2a
        .as_ref()
        .and_then(|a| a.did.clone())
        .filter(|d| !d.is_empty())
    {
        meta.identity = Some(crate::types::AgentIdentity {
            did,
            pinned_key: None,
            handle: None,
            pinned_at: None,
        });
    }
    Some(meta)
}
