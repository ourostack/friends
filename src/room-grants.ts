// Scoped room grants: fail-closed external default + live, owner-authorized read-only
// project scopes for rooms and live meetings.
//
// Hard structural invariants (enforced identically in crates/ouro-friends/src/room_grants.rs):
//   1. Only explicitly named, non-sealed project scopes (e.g. "q1-pilot") can be granted
//      or unlocked — NEVER private_1on1, wildcards, global internal notes, or mutating
//      control-plane / personal tools.
//   2. Any unapproved external, cross-tenant, unauthenticated, anonymous, voiceprint-only,
//      or peer-agent participant in the room immediately drops effective room scopes back
//      to fail-closed ([]) — zero silent transitive leakage to a 3rd party.
//   3. Revoking a grant (or closing the room session / TTL expiry) immediately seals the
//      scope back to default.

import { randomUUID } from "node:crypto"

import type { AuditSink } from "./audit"
import { isIsoDate } from "./grants"
import { emitNervesEvent } from "./observability"
import type { RoomGrantStore } from "./room-grant-store"
import type { FriendStore } from "./store"
import type { FriendRecord, IdentityProvider } from "./types"
import { isIdentityProvider } from "./types"
import { isSafeRecordId } from "./util/safe-id"

/** Maximum allowed TTL for a scoped room grant (365 days in seconds). */
export const MAX_ROOM_GRANT_TTL_SECONDS = 365 * 24 * 60 * 60

/** Maximum length of a normalized room scope identifier. */
export const MAX_ROOM_SCOPE_LEN = 64

const SCOPE_SYNTAX = /^[a-z0-9][a-z0-9._:/-]{0,63}$/

const SEALED_EXACT_SCOPES: ReadonlySet<string> = new Set([
  "*",
  "all",
  "any",
  "wildcard",
  "global",
  "global_internal",
  "internal_all",
  "internal_global",
  "private",
  "private_1on1",
  "private_notes",
  "personal",
  "personal_notes",
  "owner",
  "owner_memory",
  "owner_notes",
  "mutating",
  "file_write",
  "file_writes",
  "set_trust",
  "set_access",
  "connect_to",
  "grant_share",
  "revoke_share",
  "grant_room_scope",
  "revoke_room_scope",
  "__proto__",
  "constructor",
  "prototype",
])

const SEALED_SCOPE_PREFIXES: readonly string[] = [
  "private_",
  "private:",
  "private.",
  "private/",
  "personal_",
  "personal:",
  "personal.",
  "owner_",
  "owner:",
  "owner.",
  "global_",
  "global:",
  "global.",
  "memory.",
  "memory:",
  "tools.",
  "tools:",
  "friends_",
  "friends:",
  "admin",
  "system",
  "root",
]

export interface RoomParticipantRef {
  provider: IdentityProvider
  externalId: string
  tenantId?: string
}

export interface ScopedRoomGrant {
  id: string
  roomId: string
  scopes: string[]
  approvedParticipants: RoomParticipantRef[]
  grantedBy: string
  grantedAt: string
  expiresAt?: string
  revokedAt?: string
  reason?: string
}

export interface ListedRoomGrant extends ScopedRoomGrant {
  effective: boolean
}

export interface RoomRosterEntry {
  provider: string
  externalId: string
  tenantId?: string
  participantType?: string
  authenticated?: boolean
  identitySource?: string
}

export interface UnapprovedRoomParticipant {
  provider: string
  externalId: string
  tenantId?: string
  participantType: string
  reason: string
}

export interface RoomScopeSealedInvariants {
  privateMemorySealed: true
  globalInternalSealed: true
  mutatingToolsSealed: true
}

export type RoomScopeEvaluationReason =
  | "scopes_active"
  | "no_active_grants"
  | "unapproved_external_present"
  | "non_grantable_participant_present"
  | "no_common_scope"
  | "unverified_roster"
  | "roster_not_provided"
  | "empty_roster"

export type ScopeDecisionReason =
  | "granted"
  | "scope_sealed"
  | "scope_invalid"
  | "scope_not_granted"
  | "unapproved_external_present"
  | "non_grantable_participant_present"
  | "unverified_roster"
  | "roster_not_provided"
  | "empty_roster"

export interface ScopeDecision {
  allowed: boolean
  reason: ScopeDecisionReason
}

export interface EvaluateRoomScopesPureInput {
  roomId: string
  grants: readonly ScopedRoomGrant[]
  roster?: readonly RoomRosterEntry[]
  homeTenantId?: string
  rosterVerified?: boolean
  requestedScopes?: readonly string[]
  nowMs: number
}

export interface RoomScopeEvaluation {
  roomId: string
  activeScopes: string[]
  failClosed: boolean
  reason: RoomScopeEvaluationReason
  unapprovedExternalParticipants: UnapprovedRoomParticipant[]
  scopeDecisions: Record<string, ScopeDecision>
  sealedInvariants: RoomScopeSealedInvariants
}

export interface EvaluateRoomScopesResult extends RoomScopeEvaluation {
  grants: ListedRoomGrant[]
}

const SEALED_INVARIANTS: RoomScopeSealedInvariants = Object.freeze({
  privateMemorySealed: true,
  globalInternalSealed: true,
  mutatingToolsSealed: true,
})

function normalizeOptionalId(value?: string): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

/** Whether `scope` names a structurally sealed domain (`private_1on1`, wildcards,
 * global internal notes, memory/tool capabilities, or control-plane mutations) that
 * a scoped room grant can NEVER unlock. */
export function isSealedRoomScope(scope: string): boolean {
  const lower = scope.trim().toLowerCase()
  if (lower.length === 0) return false
  if (lower.includes("*")) return true
  if (SEALED_EXACT_SCOPES.has(lower)) return true
  return SEALED_SCOPE_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

/** Normalize a candidate room scope to lowercase, returning `null` if it is
 * structurally sealed or syntactically invalid. */
export function normalizeRoomScope(scope: string): string | null {
  const lower = scope.trim().toLowerCase()
  if (isSealedRoomScope(lower)) return null
  if (lower.length === 0 || lower.length > MAX_ROOM_SCOPE_LEN || lower.includes("..")) return null
  if (!SCOPE_SYNTAX.test(lower)) return null
  return lower
}

/** Whether `scope` is valid and grantable for a scoped room grant. */
export function isGrantableRoomScope(scope: unknown): scope is string {
  return typeof scope === "string" && normalizeRoomScope(scope) !== null
}

/** Normalize a human external participant reference; rejects blank IDs and `a2a-agent`. */
export function normalizeRoomParticipantRef(ref: RoomParticipantRef): RoomParticipantRef | null {
  if (!isIdentityProvider(ref.provider) || ref.provider === "a2a-agent") return null
  const externalId = ref.externalId.trim()
  if (externalId.length === 0) return null
  const tenantId = normalizeOptionalId(ref.tenantId)
  return {
    provider: ref.provider,
    externalId,
    ...(tenantId !== undefined ? { tenantId } : {}),
  }
}

/** Whether `friend` is an active human `family` owner with no pending DID trust reset,
 * authorized to mint or revoke scoped room grants. */
export function isVerifiedRoomGrantOwner(friend: FriendRecord): boolean {
  return (
    (friend.kind ?? "human") === "human" &&
    friend.trustLevel === "family" &&
    friend.admissionState === "active" &&
    friend.trustReset === undefined
  )
}

/** Whether a scoped room grant is structurally valid and currently active at `now`.
 * Fails closed on revocation, expiry, malformed dates, sealed scopes, or invalid refs. */
export function isRoomGrantEffective(grant: ScopedRoomGrant, now: Date | number = new Date()): boolean {
  const nowMs = typeof now === "number" ? now : now.getTime()
  if (grant.revokedAt !== undefined) return false
  if (grant.roomId.trim().length === 0 || grant.grantedBy.trim().length === 0) return false
  if (grant.scopes.length === 0 || !grant.scopes.every((s) => isGrantableRoomScope(s))) return false
  if (!grant.approvedParticipants.every((p) => normalizeRoomParticipantRef(p) !== null)) return false
  if (grant.expiresAt !== undefined) {
    if (!isIsoDate(grant.expiresAt) || Date.parse(grant.expiresAt) <= nowMs) return false
  }
  return true
}

type ClassifiedEntry =
  | { kind: "internal" }
  | { kind: "external"; ref: RoomParticipantRef; participantType: string }
  | { kind: "non_grantable"; unapproved: UnapprovedRoomParticipant }

function classifyRosterEntry(entry: RoomRosterEntry, homeTenantId?: string): ClassifiedEntry {
  const externalId = entry.externalId.trim()
  const tenantId = normalizeOptionalId(entry.tenantId)
  const participantType = entry.participantType?.trim() || "unknown"

  const nonGrantable = (reason: string): ClassifiedEntry => ({
    kind: "non_grantable",
    unapproved: {
      provider: entry.provider,
      externalId,
      ...(tenantId !== undefined ? { tenantId } : {}),
      participantType,
      reason,
    },
  })

  if (!isIdentityProvider(entry.provider) || externalId.length === 0) {
    return nonGrantable("invalid_identity")
  }
  if (
    entry.authenticated === false ||
    (entry.identitySource !== undefined && entry.identitySource !== "platform_verified")
  ) {
    return nonGrantable("unverified_speaker_identity")
  }
  if (entry.provider === "a2a-agent" || participantType === "agent_peer") {
    return nonGrantable("agent_peer_not_elevated")
  }
  if (participantType === "anonymous") {
    return nonGrantable("anonymous_participant")
  }

  const isInternal =
    participantType === "internal" &&
    (homeTenantId === undefined || tenantId === homeTenantId)
  if (isInternal) {
    return { kind: "internal" }
  }

  return {
    kind: "external",
    ref: {
      provider: entry.provider,
      externalId,
      ...(tenantId !== undefined ? { tenantId } : {}),
    },
    participantType,
  }
}

function participantRefEquals(a: RoomParticipantRef, b: RoomParticipantRef): boolean {
  // Called only on grants already validated by `isRoomGrantEffective`.
  const norm = normalizeRoomParticipantRef(a)!
  return norm.provider === b.provider && norm.externalId === b.externalId && norm.tenantId === b.tenantId
}

function buildScopeDecisions(
  requestedScopes: readonly string[],
  activeScopes: ReadonlySet<string>,
  evalReason: RoomScopeEvaluationReason,
): Record<string, ScopeDecision> {
  const decisions: Record<string, ScopeDecision> = {}
  for (const raw of requestedScopes) {
    if (isSealedRoomScope(raw)) {
      decisions[raw] = { allowed: false, reason: "scope_sealed" }
      continue
    }
    const norm = normalizeRoomScope(raw)
    if (norm === null) {
      decisions[raw] = { allowed: false, reason: "scope_invalid" }
      continue
    }
    if (activeScopes.has(norm)) {
      decisions[raw] = { allowed: true, reason: "granted" }
      continue
    }
    const denyReason: ScopeDecisionReason =
      evalReason === "unapproved_external_present" ||
      evalReason === "non_grantable_participant_present" ||
      evalReason === "unverified_roster" ||
      evalReason === "roster_not_provided" ||
      evalReason === "empty_roster"
        ? evalReason
        : "scope_not_granted"
    decisions[raw] = { allowed: false, reason: denyReason }
  }
  return decisions
}

/** Pure room-scope evaluation matching `ouro_friends::room_grants::evaluate_room_scopes`
 * byte-for-byte (verified by golden vectors and WASM parity tests). */
export function evaluateRoomScopesPure(input: EvaluateRoomScopesPureInput): RoomScopeEvaluation {
  const roomId = input.roomId.trim()
  const homeTenantId = normalizeOptionalId(input.homeTenantId)
  const rosterVerified = input.rosterVerified !== false
  const requestedScopes = input.requestedScopes ?? []

  const finish = (
    active: Set<string>,
    failClosed: boolean,
    reason: RoomScopeEvaluationReason,
    unapproved: UnapprovedRoomParticipant[],
  ): RoomScopeEvaluation => ({
    roomId,
    activeScopes: Array.from(active).sort(),
    failClosed,
    reason,
    unapprovedExternalParticipants: unapproved,
    scopeDecisions: buildScopeDecisions(requestedScopes, active, reason),
    sealedInvariants: { ...SEALED_INVARIANTS },
  })

  if (!rosterVerified) {
    return finish(new Set(), true, "unverified_roster", [])
  }
  if (input.roster === undefined) {
    return finish(new Set(), true, "roster_not_provided", [])
  }
  if (input.roster.length === 0) {
    return finish(new Set(), true, "empty_roster", [])
  }

  const externals: Array<{ ref: RoomParticipantRef; participantType: string }> = []
  const nonGrantables: UnapprovedRoomParticipant[] = []

  for (const entry of input.roster) {
    const classified = classifyRosterEntry(entry, homeTenantId)
    if (classified.kind === "external") {
      externals.push({ ref: classified.ref, participantType: classified.participantType })
    } else if (classified.kind === "non_grantable") {
      nonGrantables.push(classified.unapproved)
    }
  }

  if (nonGrantables.length > 0) {
    return finish(new Set(), true, "non_grantable_participant_present", nonGrantables)
  }

  const effectiveGrants = input.grants.filter(
    (g) => g.roomId.trim() === roomId && isRoomGrantEffective(g, input.nowMs),
  )

  if (effectiveGrants.length === 0) {
    const unapproved: UnapprovedRoomParticipant[] = externals.map(({ ref, participantType }) => ({
      provider: ref.provider,
      externalId: ref.externalId,
      ...(ref.tenantId !== undefined ? { tenantId: ref.tenantId } : {}),
      participantType,
      reason: "no_active_grants",
    }))
    return finish(new Set(), true, "no_active_grants", unapproved)
  }

  if (externals.length === 0) {
    const union = new Set<string>()
    for (const grant of effectiveGrants) {
      for (const scope of grant.scopes) {
        union.add(normalizeRoomScope(scope)!)
      }
    }
    return finish(union, false, "scopes_active", [])
  }

  const unapproved: UnapprovedRoomParticipant[] = []
  const perExternalScopes: Array<Set<string>> = []

  for (const { ref, participantType } of externals) {
    const covered = new Set<string>()
    for (const grant of effectiveGrants) {
      if (grant.approvedParticipants.some((allowed) => participantRefEquals(allowed, ref))) {
        for (const scope of grant.scopes) {
          covered.add(normalizeRoomScope(scope)!)
        }
      }
    }
    if (covered.size === 0) {
      unapproved.push({
        provider: ref.provider,
        externalId: ref.externalId,
        ...(ref.tenantId !== undefined ? { tenantId: ref.tenantId } : {}),
        participantType,
        reason: "participant_not_approved",
      })
    } else {
      perExternalScopes.push(covered)
    }
  }

  if (unapproved.length > 0) {
    return finish(new Set(), true, "unapproved_external_present", unapproved)
  }

  let intersection = perExternalScopes[0]!
  for (let i = 1; i < perExternalScopes.length; i += 1) {
    const next = perExternalScopes[i]!
    intersection = new Set(Array.from(intersection).filter((s) => next.has(s)))
  }

  if (intersection.size === 0) {
    return finish(new Set(), true, "no_common_scope", [])
  }

  return finish(intersection, false, "scopes_active", [])
}

export interface GrantRoomScopeInput {
  roomId: string
  scopes: readonly string[]
  grantedBy: string
  participants?: readonly RoomParticipantRef[]
  expiresAt?: string
  ttlSeconds?: number
  reason?: string
  now?: Date
}

export interface RoomGrantControlContext {
  actor?: string
  originSense?: string
  sink?: AuditSink
}

export interface GrantRoomScopeResult {
  ok: boolean
  status: "granted" | "unauthorized" | "forbidden_scope" | "invalid"
  grant?: ScopedRoomGrant
  message?: string
}

/** Mint an explicit, owner-verified, revocable scoped room grant. */
export async function grantRoomScope(
  store: FriendStore,
  roomGrants: RoomGrantStore,
  input: GrantRoomScopeInput,
  ctx?: RoomGrantControlContext,
): Promise<GrantRoomScopeResult> {
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  const roomId = input.roomId.trim()
  if (roomId.length === 0) {
    return { ok: false, status: "invalid", message: "room_id is required" }
  }
  const grantedBy = input.grantedBy.trim()
  if (grantedBy.length === 0) {
    return { ok: false, status: "invalid", message: "granted_by (verified owner friend id) is required" }
  }

  const owner = await store.get(grantedBy)
  if (!owner || !isVerifiedRoomGrantOwner(owner)) {
    return {
      ok: false,
      status: "unauthorized",
      message: "only an active human family owner with no pending trust reset may grant room scopes",
    }
  }

  if (input.scopes.length === 0) {
    return { ok: false, status: "invalid", message: "at least one project scope is required" }
  }

  const normalizedScopes = new Set<string>()
  for (const rawScope of input.scopes) {
    if (isSealedRoomScope(rawScope)) {
      return {
        ok: false,
        status: "forbidden_scope",
        message: `scope '${rawScope}' is structurally sealed and cannot be granted to a room`,
      }
    }
    const norm = normalizeRoomScope(rawScope)
    if (norm === null) {
      return {
        ok: false,
        status: "invalid",
        message: `scope '${rawScope}' is invalid; use lowercase project scope identifiers such as 'q1-pilot'`,
      }
    }
    normalizedScopes.add(norm)
  }

  const approvedParticipants: RoomParticipantRef[] = []
  const seenKeys = new Set<string>()
  for (const participant of input.participants ?? []) {
    const norm = normalizeRoomParticipantRef(participant)
    if (!norm) {
      return {
        ok: false,
        status: "invalid",
        message:
          "approved participants must have a non-empty externalId and a human identity provider (never a2a-agent)",
      }
    }
    const key = `${norm.provider}:${norm.externalId}:${norm.tenantId ?? ""}`
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      approvedParticipants.push(norm)
    }
  }

  if (input.expiresAt !== undefined && input.ttlSeconds !== undefined) {
    return { ok: false, status: "invalid", message: "pass either expires_at or ttl_seconds, not both" }
  }

  let expiresAt: string | undefined
  if (input.expiresAt !== undefined) {
    if (!isIsoDate(input.expiresAt)) {
      return { ok: false, status: "invalid", message: "expires_at must be a valid ISO 8601 date or timestamp" }
    }
    if (Date.parse(input.expiresAt) <= nowMs) {
      return { ok: false, status: "invalid", message: "expires_at must be in the future" }
    }
    expiresAt = input.expiresAt
  } else if (input.ttlSeconds !== undefined) {
    if (
      !Number.isInteger(input.ttlSeconds) ||
      input.ttlSeconds < 1 ||
      input.ttlSeconds > MAX_ROOM_GRANT_TTL_SECONDS
    ) {
      return {
        ok: false,
        status: "invalid",
        message: `ttl_seconds must be a whole number between 1 and ${MAX_ROOM_GRANT_TTL_SECONDS}`,
      }
    }
    expiresAt = new Date(nowMs + input.ttlSeconds * 1000).toISOString()
  }

  const reason = normalizeOptionalId(input.reason)
  const grantedAt = now.toISOString()
  const grant: ScopedRoomGrant = {
    id: randomUUID(),
    roomId,
    scopes: Array.from(normalizedScopes).sort(),
    approvedParticipants,
    grantedBy,
    grantedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }

  await roomGrants.put(grant.id, grant)

  if (ctx?.sink) {
    await ctx.sink.append({
      action: "grant_room_scope",
      targetId: owner.id,
      level: owner.trustLevel!,
      roomId: grant.roomId,
      scopes: grant.scopes,
      grantId: grant.id,
      actor: ctx.actor ?? "unknown",
      ...(ctx.originSense !== undefined ? { originSense: ctx.originSense } : {}),
      ts: grantedAt,
    })
  }

  emitNervesEvent({
    component: "friends",
    event: "friends.room_scope_granted",
    message: "granted scoped room elevation",
    meta: {
      roomId: grant.roomId,
      scopeCount: grant.scopes.length,
      approvedParticipantCount: grant.approvedParticipants.length,
      hasExpiry: grant.expiresAt !== undefined,
    },
  })

  return { ok: true, status: "granted", grant }
}

export interface RevokeRoomScopeInput {
  grantId?: string
  roomId?: string
  revokedBy?: string
  now?: Date
}

export interface RevokeRoomScopeResult {
  ok: boolean
  status: "revoked" | "not_found" | "noop" | "invalid" | "unauthorized"
  revokedCount: number
  grants: ScopedRoomGrant[]
  message?: string
}

/** Revoke one scoped room grant by `grantId` OR seal all active grants for a `roomId`.
 * Tombstones each grant (`revokedAt`) so the audit trail survives. */
export async function revokeRoomScope(
  store: FriendStore,
  roomGrants: RoomGrantStore,
  input: RevokeRoomScopeInput,
  ctx?: RoomGrantControlContext,
): Promise<RevokeRoomScopeResult> {
  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const grantId = normalizeOptionalId(input.grantId)
  const roomId = normalizeOptionalId(input.roomId)

  if (grantId === undefined && roomId === undefined) {
    return {
      ok: false,
      status: "invalid",
      revokedCount: 0,
      grants: [],
      message: "revoke_room_scope requires grant_id or room_id",
    }
  }
  if (grantId !== undefined && roomId !== undefined) {
    return {
      ok: false,
      status: "invalid",
      revokedCount: 0,
      grants: [],
      message: "pass either grant_id or room_id, not both",
    }
  }

  let owner: FriendRecord | null = null
  if (input.revokedBy !== undefined) {
    const revokedBy = input.revokedBy.trim()
    owner = revokedBy.length > 0 ? await store.get(revokedBy) : null
    if (!owner || !isVerifiedRoomGrantOwner(owner)) {
      return {
        ok: false,
        status: "unauthorized",
        revokedCount: 0,
        grants: [],
        message: "revoked_by must reference an active human family owner with no pending trust reset",
      }
    }
  }

  if (grantId !== undefined) {
    if (!isSafeRecordId(grantId)) {
      return {
        ok: false,
        status: "invalid",
        revokedCount: 0,
        grants: [],
        message: "grant_id must contain only letters, digits, dots, underscores, and hyphens",
      }
    }
    const existing = await roomGrants.get(grantId)
    if (!existing) {
      return { ok: false, status: "not_found", revokedCount: 0, grants: [], message: "room grant not found" }
    }
    if (existing.revokedAt !== undefined) {
      return { ok: true, status: "noop", revokedCount: 0, grants: [existing] }
    }
    const revoked: ScopedRoomGrant = { ...existing, id: grantId, revokedAt: nowIso }
    await roomGrants.put(grantId, revoked)
    if (ctx?.sink) {
      await ctx.sink.append({
        action: "revoke_room_scope",
        targetId: owner?.id ?? existing.grantedBy,
        level: owner?.trustLevel ?? "family",
        roomId: revoked.roomId,
        scopes: revoked.scopes,
        grantId: revoked.id,
        actor: ctx.actor ?? "unknown",
        ...(ctx.originSense !== undefined ? { originSense: ctx.originSense } : {}),
        ts: nowIso,
      })
    }
    emitNervesEvent({
      component: "friends",
      event: "friends.room_scope_revoked",
      message: "revoked scoped room grant",
      meta: { roomId: revoked.roomId, revokedCount: 1 },
    })
    return { ok: true, status: "revoked", revokedCount: 1, grants: [revoked] }
  }

  const all = await roomGrants.listAll()
  const revokedGrants: ScopedRoomGrant[] = []
  for (const existing of all) {
    if (existing.roomId !== roomId || existing.revokedAt !== undefined) continue
    const revoked: ScopedRoomGrant = { ...existing, revokedAt: nowIso }
    await roomGrants.put(revoked.id, revoked)
    revokedGrants.push(revoked)
    if (ctx?.sink) {
      await ctx.sink.append({
        action: "revoke_room_scope",
        targetId: owner?.id ?? existing.grantedBy,
        level: owner?.trustLevel ?? "family",
        roomId: revoked.roomId,
        scopes: revoked.scopes,
        grantId: revoked.id,
        actor: ctx.actor ?? "unknown",
        ...(ctx.originSense !== undefined ? { originSense: ctx.originSense } : {}),
        ts: nowIso,
      })
    }
  }

  emitNervesEvent({
    component: "friends",
    event: "friends.room_scope_revoked",
    message: "revoked room scoped grants",
    meta: { roomId: roomId!, revokedCount: revokedGrants.length },
  })

  return {
    ok: true,
    status: revokedGrants.length > 0 ? "revoked" : "noop",
    revokedCount: revokedGrants.length,
    grants: revokedGrants,
  }
}

export interface EvaluateRoomScopesInput {
  roomId: string
  roster?: readonly RoomRosterEntry[]
  homeTenantId?: string
  rosterVerified?: boolean
  requestedScopes?: readonly string[]
  includeInactive?: boolean
  now?: Date
}

/** Store-backed room scope evaluation: verifies each stored grant's `grantedBy` is
 * still an active human `family` owner, validates internal roster participants against
 * `store` (downgrading stored agents, revoked accounts, or pending trust resets), and
 * runs `evaluateRoomScopesPure`. */
export async function evaluateRoomScopes(
  store: FriendStore,
  roomGrants: RoomGrantStore,
  input: EvaluateRoomScopesInput,
): Promise<EvaluateRoomScopesResult> {
  const roomId = input.roomId.trim()
  const nowMs = (input.now ?? new Date()).getTime()
  const all = await roomGrants.listAll()
  const roomSpecific = all.filter((g) => g.roomId === roomId)

  const verifiedGrants: ScopedRoomGrant[] = []
  const listedGrants: ListedRoomGrant[] = []

  for (const grant of roomSpecific) {
    const owner = await store.get(grant.grantedBy)
    const ownerValid = owner !== null && isVerifiedRoomGrantOwner(owner)
    const effective = ownerValid && isRoomGrantEffective(grant, nowMs)
    if (ownerValid) verifiedGrants.push(grant)
    if (input.includeInactive === true || effective) {
      listedGrants.push({ ...grant, effective })
    }
  }

  let checkedRoster: RoomRosterEntry[] | undefined
  if (input.roster !== undefined) {
    checkedRoster = await Promise.all(
      input.roster.map(async (entry) => {
        const externalId = entry.externalId.trim()
        if (entry.participantType === "internal" && externalId.length > 0) {
          const tenantId = normalizeOptionalId(entry.tenantId)
          const friend = await store.findByExternalId(entry.provider, externalId, tenantId)
          if (friend) {
            if (friend.kind === "agent") {
              return { ...entry, participantType: "agent_peer" }
            }
            if (friend.admissionState === "revoked" || friend.trustReset !== undefined) {
              return { ...entry, authenticated: false }
            }
          }
        }
        return entry
      }),
    )
  }

  const evaluation = evaluateRoomScopesPure({
    roomId,
    grants: verifiedGrants,
    roster: checkedRoster,
    homeTenantId: input.homeTenantId,
    rosterVerified: input.rosterVerified,
    requestedScopes: input.requestedScopes,
    nowMs,
  })

  emitNervesEvent({
    component: "friends",
    event: "friends.room_scopes_evaluated",
    message: "evaluated scoped room grants",
    meta: {
      roomId,
      activeScopeCount: evaluation.activeScopes.length,
      failClosed: evaluation.failClosed,
      reason: evaluation.reason,
    },
  })

  return {
    ...evaluation,
    grants: listedGrants,
  }
}
