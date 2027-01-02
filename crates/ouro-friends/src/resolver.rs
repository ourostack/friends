//! `FriendResolver`: external identity in, a `FriendRecord` out (created on first contact).

use crate::error::Result;
use crate::iso::now_iso;
use crate::store::{FriendStore, PutOptions};
use crate::types::*;
use serde_json::{json, Number};

#[derive(Debug, Clone)]
pub struct ResolverParams {
    pub provider: IdentityProvider,
    pub external_id: String,
    pub tenant_id: Option<String>,
    pub display_name: String,
}

#[derive(Debug, Clone, Default)]
pub struct ResolverContext {
    /// The OS user that owns the daemon; the local friend naming them is family.
    pub machine_owner: Option<String>,
    /// The host verified this peer as a key-verified member of the pinned account roster.
    pub roster_family: bool,
}

/// True when (provider, externalId) names the local machine owner: the bare username or `user@host`.
pub fn is_local_machine_owner_identity(
    provider: IdentityProvider,
    external_id: &str,
    owner: Option<&str>,
) -> bool {
    let Some(owner) = owner.filter(|o| !o.is_empty()) else {
        return false;
    };
    provider == IdentityProvider::Local
        && (external_id == owner || external_id.starts_with(&format!("{owner}@")))
}

pub struct FriendResolver<'a> {
    store: &'a dyn FriendStore,
    params: ResolverParams,
    context: ResolverContext,
}

impl<'a> FriendResolver<'a> {
    pub fn new(
        store: &'a dyn FriendStore,
        params: ResolverParams,
        context: ResolverContext,
    ) -> Self {
        FriendResolver {
            store,
            params,
            context,
        }
    }

    /// Find the friend by external id or create one. The first friend on a truly empty store is
    /// imprinted as family; a store that cannot be read is NOT empty, so it errors instead of
    /// minting authority, and a record that did not persist is never returned.
    pub fn resolve(&self) -> Result<FriendRecord> {
        let p = &self.params;
        // A failed search falls through to create, as the TypeScript resolver does.
        if let Ok(Some(existing)) = self.store.find_by_external_id(
            p.provider.as_str(),
            &p.external_id,
            p.tenant_id.as_deref(),
        ) {
            return Ok(existing);
        }
        let first_imprint = !self.store.has_any_friends()?;
        let now = now_iso();
        let is_agent = p.provider == IdentityProvider::A2aAgent;
        let owner = is_local_machine_owner_identity(
            p.provider,
            &p.external_id,
            self.context.machine_owner.as_deref(),
        );
        let imessage_group =
            p.provider == IdentityProvider::ImessageHandle && p.external_id.starts_with("group:");

        let mut record = FriendRecord::new(&crate::random_uuid(), &p.display_name, &now);
        let (role, family_by) = if self.context.roster_family {
            ("family", Some(TrustSourceHow::AccountRoster))
        } else if is_agent {
            ("agent-peer", None)
        } else if first_imprint {
            ("primary", Some(TrustSourceHow::FirstContact))
        } else if owner {
            ("family", Some(TrustSourceHow::MachineOwner))
        } else {
            ("stranger", None)
        };
        record.role = role.to_string();
        record.trust_level = match family_by {
            Some(_) => TrustLevel::Family,
            None => TrustLevel::Stranger,
        };
        record.trust_source = family_by.map(|how| TrustSource::new(TrustLevel::Family, how, &now));
        record.external_ids.push(ExternalId {
            provider: p.provider,
            external_id: p.external_id.clone(),
            tenant_id: p.tenant_id.clone(),
            linked_at: now.clone(),
        });
        if let Some(t) = &p.tenant_id {
            record.tenant_memberships.push(t.clone());
        }
        if p.display_name != "Unknown" {
            record.notes.insert(
                "name".into(),
                json!({ "value": p.display_name, "savedAt": now }),
            );
        }
        if imessage_group && !first_imprint {
            record.notes.insert(
                "autoCreatedGroup".into(),
                json!({ "value": "true", "savedAt": now }),
            );
        }
        if is_agent {
            record.kind = Kind::Agent;
            record.agent_meta = Some(AgentMeta {
                bundle_name: p.display_name.clone(),
                familiarity: Number::from(0),
                shared_missions: vec![],
                outcomes: vec![],
                identity: None,
                a2a: Some(A2aMeta {
                    card_url: None,
                    endpoint_url: None,
                    agent_id: Some(p.external_id.clone()),
                    protocol_version: None,
                    relay: None,
                    did: None,
                }),
                mailbox: None,
            });
        }
        self.store.put(&record.id, &record, PutOptions::default())?;
        // Hand back what the store holds (it stamps incarnation + generation).
        Ok(self.store.get(&record.id)?.unwrap_or(record))
    }
}
