//! Consent policies: may scope S of subject X be shared with recipient R?

use crate::error::Result;
use crate::grants::{is_grant_effective, GrantStore};
use crate::types::{ShareScope, TrustLevel};

pub struct ConsentDecision<'a> {
    pub subject_key: &'a str,
    pub recipient_agent_id: &'a str,
    pub recipient_trust: TrustLevel,
    pub scope: ShareScope,
    pub now_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsentPolicy {
    /// Only an effective explicit grant consents.
    Strict,
    /// An effective grant, or recipient trust of at least friend.
    TrustImplied,
    /// Identity scopes by trust; note content always by explicit grant. The default.
    Tiered,
}

fn at_least_friend(t: TrustLevel) -> bool {
    t.rank() >= TrustLevel::Friend.rank()
}

fn has_effective_grant(grants: &dyn GrantStore, d: &ConsentDecision) -> Result<bool> {
    Ok(grants.list_all()?.iter().any(|g| {
        g.subject_key == d.subject_key
            && g.recipient_agent_id == d.recipient_agent_id
            && g.scope == d.scope
            && is_grant_effective(g, d.now_ms)
    }))
}

impl ConsentPolicy {
    pub const DEFAULT: ConsentPolicy = ConsentPolicy::Tiered;

    pub fn consents(self, grants: &dyn GrantStore, d: &ConsentDecision) -> Result<bool> {
        match self {
            ConsentPolicy::Strict => has_effective_grant(grants, d),
            ConsentPolicy::TrustImplied => {
                if at_least_friend(d.recipient_trust) {
                    return Ok(true);
                }
                has_effective_grant(grants, d)
            }
            ConsentPolicy::Tiered => {
                if d.scope == ShareScope::Identity {
                    return Ok(
                        d.recipient_trust == TrustLevel::Family || has_effective_grant(grants, d)?
                    );
                }
                if d.scope.is_identity_scope() {
                    return Ok(at_least_friend(d.recipient_trust));
                }
                has_effective_grant(grants, d)
            }
        }
    }
}
