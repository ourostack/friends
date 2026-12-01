// Trust-level to OpenClaw Multiplayer `gateway.roles` projection.
//
// Projects `@ouro.bot/friends` trust tiers and admission state onto OpenClaw
// Multiplayer named operator roles (`gateway.roles.definitions` and
// `gateway.roles.assignments.byGithubLogin`) while keeping social trust
// strictly separate from administrative privilege:
//   - Never grants `operator.admin` implicitly.
//   - Fails closed on non-active admission states (`revoked` / `unverified`),
//     agent peers (`kind: "agent"`), unknown/stranger trust levels, and
//     unverified `importedExternalIds`.
//   - On duplicate GitHub login claims across records, selects the stricter
//     (lower-privilege) role.

import type { AdmissionState, FriendRecord, TrustLevel } from "../types"

export type OpenClawRoleName = "maintainer" | "member" | "collaborator" | "guest"

export type OpenClawInvitedPermission = "read-only" | "guarded" | "workspace" | "full"

export interface OpenClawRoleSessionsPolicy {
  others: "write" | "invited" | "none"
  maxInvitedAccess?: "send" | "read"
  invitedPermission?: OpenClawInvitedPermission
}

export interface OpenClawRoleDefinition {
  sessions: OpenClawRoleSessionsPolicy
  scopes: readonly string[]
  sandbox?: "required"
  agents?: readonly string[]
}

export type OpenClawRoleProjectionReason =
  | "admission_not_active"
  | "agent_peer_not_human_operator"
  | "trust_family"
  | "trust_friend"
  | "trust_acquaintance"
  | "untrusted_or_unknown"

export interface ProjectOpenClawRoleInput {
  trustLevel?: TrustLevel
  admissionState?: AdmissionState
  kind?: "human" | "agent"
}

export interface ProjectedOpenClawRole {
  role: OpenClawRoleName
  admitted: boolean
  reason: OpenClawRoleProjectionReason
  definition: OpenClawRoleDefinition
}

export interface OpenClawGatewayRolesConfig {
  default: "guest"
  assignments: {
    byGithubLogin: Record<string, OpenClawRoleName>
  }
  definitions: Record<OpenClawRoleName, OpenClawRoleDefinition>
}

export interface BuildOpenClawGatewayRolesOptions {
  agents?: readonly string[]
}

const ROLE_RANK: Readonly<Record<OpenClawRoleName, number>> = Object.freeze({
  guest: 0,
  collaborator: 1,
  member: 2,
  maintainer: 3,
})

/**
 * Canonical OpenClaw Multiplayer role definitions projected from Friends trust
 * tiers. Mirrors OpenClaw's documented operator scopes and Participate
 * collaborator policy (`gateway.roles.definitions`).
 */
export const OPENCLAW_ROLE_DEFINITIONS: Readonly<Record<OpenClawRoleName, OpenClawRoleDefinition>> = Object.freeze({
  maintainer: Object.freeze({
    sessions: Object.freeze({ others: "write" }),
    scopes: Object.freeze(["operator.read", "operator.write", "operator.approvals", "operator.cron"]),
  }),
  member: Object.freeze({
    sessions: Object.freeze({
      others: "invited",
      maxInvitedAccess: "send",
      invitedPermission: "workspace",
    }),
    scopes: Object.freeze(["operator.read", "operator.sessions.read", "operator.sessions.write", "operator.cron"]),
  }),
  collaborator: Object.freeze({
    sessions: Object.freeze({
      others: "invited",
      maxInvitedAccess: "send",
      invitedPermission: "read-only",
    }),
    scopes: Object.freeze(["operator.sessions.read"]),
    sandbox: "required",
  }),
  guest: Object.freeze({
    sessions: Object.freeze({ others: "none" }),
    scopes: Object.freeze([]),
    sandbox: "required",
  }),
})

function cloneDefinition(role: OpenClawRoleName, agents?: readonly string[]): OpenClawRoleDefinition {
  const base = OPENCLAW_ROLE_DEFINITIONS[role]
  const definition: OpenClawRoleDefinition = {
    sessions: { ...base.sessions },
    scopes: [...base.scopes],
  }
  if (base.sandbox !== undefined) {
    definition.sandbox = base.sandbox
  }
  if (agents !== undefined && agents.length > 0 && role !== "guest") {
    definition.agents = [...agents]
  }
  return definition
}

/**
 * Project a Friends trust tier + admission state onto an OpenClaw Multiplayer
 * operator role. Always fails closed to `"guest"` when admission is not active,
 * the party is a peer agent, or the trust tier is stranger/missing.
 */
export function projectTrustLevelToOpenClawRole(input: ProjectOpenClawRoleInput): ProjectedOpenClawRole {
  if (input.admissionState !== undefined && input.admissionState !== "active") {
    return {
      role: "guest",
      admitted: false,
      reason: "admission_not_active",
      definition: cloneDefinition("guest"),
    }
  }
  if (input.kind === "agent") {
    return {
      role: "guest",
      admitted: false,
      reason: "agent_peer_not_human_operator",
      definition: cloneDefinition("guest"),
    }
  }
  switch (input.trustLevel) {
    case "family":
      return {
        role: "maintainer",
        admitted: true,
        reason: "trust_family",
        definition: cloneDefinition("maintainer"),
      }
    case "friend":
      return {
        role: "member",
        admitted: true,
        reason: "trust_friend",
        definition: cloneDefinition("member"),
      }
    case "acquaintance":
      return {
        role: "collaborator",
        admitted: true,
        reason: "trust_acquaintance",
        definition: cloneDefinition("collaborator"),
      }
    default:
      return {
        role: "guest",
        admitted: false,
        reason: "untrusted_or_unknown",
        definition: cloneDefinition("guest"),
      }
  }
}

/** Convenience projection directly from a `FriendRecord`. */
export function projectFriendToOpenClawRole(
  record: Pick<FriendRecord, "trustLevel" | "admissionState" | "kind">,
): ProjectedOpenClawRole {
  return projectTrustLevelToOpenClawRole({
    trustLevel: record.trustLevel,
    admissionState: record.admissionState,
    kind: record.kind,
  })
}

/**
 * Build an OpenClaw `gateway.roles` configuration block from first-party
 * `FriendRecord` entries. Only verified first-party `externalIds` with
 * `provider: "github"` are projected; `importedExternalIds` are never consulted.
 * If two records claim the same GitHub login, the stricter (lower-privilege)
 * role wins fail-closed.
 */
export function buildOpenClawGatewayRolesConfig(
  records: readonly FriendRecord[],
  options: BuildOpenClawGatewayRolesOptions = {},
): OpenClawGatewayRolesConfig {
  const byGithubLogin: Record<string, OpenClawRoleName> = Object.create(null) as Record<string, OpenClawRoleName>

  for (const record of records) {
    const projected = projectFriendToOpenClawRole(record)
    for (const ext of record.externalIds) {
      if (ext.provider !== "github") continue
      const login = ext.externalId.trim().toLowerCase()
      if (login.length === 0) continue
      const existing = byGithubLogin[login]
      if (existing === undefined || ROLE_RANK[projected.role] < ROLE_RANK[existing]) {
        byGithubLogin[login] = projected.role
      }
    }
  }

  return {
    default: "guest",
    assignments: {
      byGithubLogin: { ...byGithubLogin },
    },
    definitions: {
      maintainer: cloneDefinition("maintainer", options.agents),
      member: cloneDefinition("member", options.agents),
      collaborator: cloneDefinition("collaborator", options.agents),
      guest: cloneDefinition("guest"),
    },
  }
}
