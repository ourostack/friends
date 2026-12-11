// Live voice & Teams meeting readiness primitives.
//
// Pure, store-read-only helpers for realtime voice sessions:
//   - resolveSpeaker: resolves an authenticated platform speaker ID (never
//     voiceprints) within an optional room context into effective trust tier,
//     low-latency communication style summary, and capability envelope.
//   - evaluateMeetingTransition: evaluates room trust ceiling before & after a
//     roster change, flagging ceiling drops and mandatory realtime WebSocket
//     KV-cache resets whenever lower-trust or external participants join.

import { emitNervesEvent } from "./observability"
import { resolveRoom } from "./room"
import type { RoomGrantStore } from "./room-grant-store"
import {
  evaluateRoomScopes,
  normalizeRoomScope,
  type UnapprovedRoomParticipant,
} from "./room-grants"
import type { FriendStore } from "./store"
import type {
  Channel,
  FriendRecord,
  RelationshipPolicyPrimitive,
  TrustLevel,
} from "./types"
import { isIdentityProvider } from "./types"

export type SpeakerIdentitySource = "platform_verified" | "voiceprint" | "unverified"

export type MeetingParticipantType =
  | "internal"
  | "external_guest"
  | "federated"
  | "anonymous"
  | "agent_peer"
  | "unknown"

export type SpeakerResolutionReason =
  | "verified_direct"
  | "verified_room_member"
  | "clamped_by_room_ceiling"
  | "unverified_speaker_identity"
  | "invalid_identity"
  | "unknown_speaker"
  | "admission_not_active"
  | "trust_reset_pending"
  | "agent_peer_not_elevated"
  | "external_or_untrusted_participant"
  | "tenant_mismatch"

export type MeetingToolTier = "internal_full" | "internal_team" | "group_safe" | "guest_safe"

export type MeetingMemoryScope =
  | "owner_and_shared"
  | "shared_team"
  | "meeting_public_and_group"
  | "meeting_public_only"

export interface MeetingCapabilityEnvelope {
  trustCeiling: TrustLevel
  toolTier: MeetingToolTier
  memoryScope: MeetingMemoryScope
  allowedCapabilities: readonly string[]
  restrictedCapabilities: readonly string[]
  allowPrivateMemory: boolean
  allowInternalTools: boolean
  internalContextPermitted: boolean
  /** Explicitly unlocked read-only project scopes for this room (never private_1on1, global internal notes, or mutating tools). */
  activeRoomScopes?: readonly string[]
}

export interface SpeakerStyleSummary {
  summary: string
  preferences: Record<string, RelationshipPolicyPrimitive>
  notes: Record<string, string>
}

export interface ResolveSpeakerInput {
  provider: string
  externalId: string
  tenantId?: string
  homeTenantId?: string
  displayName?: string
  groupExternalId?: string
  roomCeiling?: TrustLevel
  channel?: Channel
  authenticated?: boolean
  identitySource?: SpeakerIdentitySource
  participantType?: MeetingParticipantType
  now?: Date
}

export interface ResolveSpeakerResult {
  resolved: boolean
  authenticated: boolean
  fallbackToStranger: boolean
  reason: SpeakerResolutionReason
  speakerTrustLevel: TrustLevel
  effectiveTrustLevel: TrustLevel
  roomTrustCeiling?: TrustLevel
  friendId?: string
  displayName: string
  kind: "human" | "agent" | "unknown"
  knownVia: "direct" | "group_only" | "unknown"
  inRoom?: boolean
  capabilityEnvelope: MeetingCapabilityEnvelope
  style: SpeakerStyleSummary
}

export interface MeetingRosterParticipant {
  provider: string
  externalId: string
  displayName?: string
  tenantId?: string
  participantType?: MeetingParticipantType
  authenticated?: boolean
  identitySource?: SpeakerIdentitySource
}

export interface EvaluateMeetingTransitionInput {
  previousRoster: readonly MeetingRosterParticipant[]
  currentRoster: readonly MeetingRosterParticipant[]
  homeTenantId?: string
  groupExternalId?: string
  channel?: Channel
  rosterVerified?: boolean
  /** Optional scoped room grant store. When supplied with `groupExternalId`, transition evaluation
   * also tracks active read-only room scopes and triggers a voice session reset whenever an
   * unapproved external joiner invalidates active scopes. */
  roomGrants?: RoomGrantStore
  now?: Date
}

export interface EvaluatedMeetingParticipant {
  provider: string
  externalId: string
  displayName: string
  tenantId?: string
  participantType: MeetingParticipantType
  authenticated: boolean
  effectiveTrustLevel: TrustLevel
  friendId?: string
  externalOrUntrusted: boolean
  reason: SpeakerResolutionReason
}

export type MeetingTransitionDirection = "downgraded" | "elevated" | "unchanged"

export type VoiceSessionResetReason =
  | "ceiling_dropped"
  | "external_participant_joined"
  | "room_scope_invalidated"

export interface EvaluateMeetingTransitionResult {
  groupExternalId?: string
  channel: Channel
  ceiling_before: TrustLevel
  ceiling_after: TrustLevel
  ceiling_dropped: boolean
  requires_voice_session_reset: boolean
  reset_reasons: VoiceSessionResetReason[]
  direction: MeetingTransitionDirection
  roster_verified: boolean
  re_elevation_confirmed: boolean
  re_elevation_blocked: boolean
  joined: EvaluatedMeetingParticipant[]
  left: EvaluatedMeetingParticipant[]
  previous_participants: EvaluatedMeetingParticipant[]
  current_participants: EvaluatedMeetingParticipant[]
  capability_envelope: MeetingCapabilityEnvelope
  previous_capability_envelope: MeetingCapabilityEnvelope
  active_scopes_before?: string[]
  active_scopes_after?: string[]
  scopes_dropped?: boolean
  dropped_scopes?: string[]
  unapproved_external_participants?: UnapprovedRoomParticipant[]
}

const TRUST_RANK: Readonly<Record<TrustLevel, number>> = {
  stranger: 0,
  acquaintance: 1,
  friend: 2,
  family: 3,
}

const MEETING_PARTICIPANT_TYPES: ReadonlySet<string> = new Set<MeetingParticipantType>([
  "internal",
  "external_guest",
  "federated",
  "anonymous",
  "agent_peer",
  "unknown",
])

const SPEAKER_IDENTITY_SOURCES: ReadonlySet<string> = new Set<SpeakerIdentitySource>([
  "platform_verified",
  "voiceprint",
  "unverified",
])

const STYLE_NOTE_KEYS: ReadonlySet<string> = new Set([
  "communication_style",
  "voice_style",
  "style",
  "tone",
  "verbosity",
  "brevity",
  "pacing",
  "language",
  "pronouns",
  "preferences",
])

const MAX_STYLE_SUMMARY_CHARS = 240

const NEUTRAL_STYLE: SpeakerStyleSummary = Object.freeze({
  summary: "neutral, concise, guest-safe (no private preferences)",
  preferences: Object.freeze({}),
  notes: Object.freeze({}),
})

export function isMeetingParticipantType(value: unknown): value is MeetingParticipantType {
  return typeof value === "string" && MEETING_PARTICIPANT_TYPES.has(value)
}

export function isSpeakerIdentitySource(value: unknown): value is SpeakerIdentitySource {
  return typeof value === "string" && SPEAKER_IDENTITY_SOURCES.has(value)
}

function minTrustLevel(a: TrustLevel, b: TrustLevel): TrustLevel {
  return TRUST_RANK[a] <= TRUST_RANK[b] ? a : b
}

function applyActiveRoomScopes(
  base: MeetingCapabilityEnvelope,
  activeRoomScopes?: readonly string[],
): MeetingCapabilityEnvelope {
  if (!activeRoomScopes || activeRoomScopes.length === 0) return base
  const validSet = new Set<string>()
  for (const raw of activeRoomScopes) {
    const norm = normalizeRoomScope(raw)
    if (norm !== null) validSet.add(norm)
  }
  const valid = Array.from(validSet).sort()
  if (valid.length === 0) return base
  return {
    ...base,
    allowedCapabilities: [
      ...base.allowedCapabilities,
      ...valid.map((scope) => `room_scope.read:${scope}`),
    ],
    activeRoomScopes: valid,
  }
}

export function buildMeetingCapabilityEnvelope(
  trustCeiling: TrustLevel,
  activeRoomScopes?: readonly string[],
): MeetingCapabilityEnvelope {
  let base: MeetingCapabilityEnvelope
  switch (trustCeiling) {
    case "family":
      base = {
        trustCeiling: "family",
        toolTier: "internal_full",
        memoryScope: "owner_and_shared",
        allowedCapabilities: [
          "meeting.converse",
          "memory.owner_read",
          "memory.team_read",
          "tools.internal_read",
          "tools.internal_write",
        ],
        restrictedCapabilities: [],
        allowPrivateMemory: true,
        allowInternalTools: true,
        internalContextPermitted: true,
      }
      break
    case "friend":
      base = {
        trustCeiling: "friend",
        toolTier: "internal_team",
        memoryScope: "shared_team",
        allowedCapabilities: [
          "meeting.converse",
          "memory.team_read",
          "tools.internal_read",
          "tools.team_collaborate",
        ],
        restrictedCapabilities: [
          "memory.owner_read",
          "tools.internal_write",
        ],
        allowPrivateMemory: false,
        allowInternalTools: true,
        internalContextPermitted: true,
      }
      break
    case "acquaintance":
      base = {
        trustCeiling: "acquaintance",
        toolTier: "group_safe",
        memoryScope: "meeting_public_and_group",
        allowedCapabilities: [
          "meeting.converse",
          "memory.group_read",
          "tools.group_safe",
        ],
        restrictedCapabilities: [
          "memory.owner_read",
          "memory.team_read",
          "tools.internal_read",
          "tools.internal_write",
          "tools.team_collaborate",
        ],
        allowPrivateMemory: false,
        allowInternalTools: false,
        internalContextPermitted: false,
      }
      break
    default:
      base = {
        trustCeiling: "stranger",
        toolTier: "guest_safe",
        memoryScope: "meeting_public_only",
        allowedCapabilities: ["meeting.converse"],
        restrictedCapabilities: [
          "memory.owner_read",
          "memory.team_read",
          "memory.group_read",
          "tools.internal_read",
          "tools.internal_write",
          "tools.team_collaborate",
          "tools.group_safe",
        ],
        allowPrivateMemory: false,
        allowInternalTools: false,
        internalContextPermitted: false,
      }
      break
  }
  return applyActiveRoomScopes(base, activeRoomScopes)
}

function evaluateFriendStanding(friend: FriendRecord): {
  trustLevel: TrustLevel
  blockedReason?: SpeakerResolutionReason
} {
  if (friend.kind === "agent") {
    return { trustLevel: "stranger", blockedReason: "agent_peer_not_elevated" }
  }
  if (friend.admissionState !== undefined && friend.admissionState !== "active") {
    return { trustLevel: "stranger", blockedReason: "admission_not_active" }
  }
  if (friend.trustReset !== undefined) {
    return { trustLevel: "stranger", blockedReason: "trust_reset_pending" }
  }
  return { trustLevel: friend.trustLevel ?? "stranger" }
}

function extractSpeakerStyle(
  friend: FriendRecord,
  effectiveTrustLevel: TrustLevel,
  nowMs: number,
): SpeakerStyleSummary {
  if (effectiveTrustLevel === "stranger") {
    return {
      summary: NEUTRAL_STYLE.summary,
      preferences: {},
      notes: {},
    }
  }

  const preferences: Record<string, RelationshipPolicyPrimitive> = {}
  const rawPrefs = friend.relationshipPolicy?.preferences ?? {}
  for (const key of Object.keys(rawPrefs).sort()) {
    const pref = rawPrefs[key]
    if (pref.expiresAt !== undefined && Date.parse(pref.expiresAt) <= nowMs) {
      continue
    }
    preferences[key] = pref.value
  }

  const notes: Record<string, string> = {}
  for (const key of Object.keys(friend.notes).sort()) {
    if (!STYLE_NOTE_KEYS.has(key)) continue
    const value = friend.notes[key].value.trim()
    if (value.length > 0) {
      notes[key] = value
    }
  }

  const parts: string[] = []
  for (const [key, value] of Object.entries(preferences)) {
    parts.push(`${key}=${String(value)}`)
  }
  for (const [key, value] of Object.entries(notes)) {
    parts.push(`${key}=${value}`)
  }

  const rawSummary =
    parts.length > 0
      ? `${friend.name} (${effectiveTrustLevel}): ${parts.join("; ")}`
      : `${friend.name} (${effectiveTrustLevel}): standard internal style`
  const summary =
    rawSummary.length <= MAX_STYLE_SUMMARY_CHARS
      ? rawSummary
      : `${rawSummary.slice(0, MAX_STYLE_SUMMARY_CHARS - 1)}…`

  return { summary, preferences, notes }
}

function strangerFallback(options: {
  authenticated: boolean
  reason: SpeakerResolutionReason
  displayName: string
  kind?: "human" | "agent" | "unknown"
  friendId?: string
  speakerTrustLevel?: TrustLevel
  roomTrustCeiling?: TrustLevel
}): ResolveSpeakerResult {
  return {
    resolved: options.friendId !== undefined,
    authenticated: options.authenticated,
    fallbackToStranger: true,
    reason: options.reason,
    speakerTrustLevel: options.speakerTrustLevel ?? "stranger",
    effectiveTrustLevel: "stranger",
    ...(options.roomTrustCeiling !== undefined ? { roomTrustCeiling: options.roomTrustCeiling } : {}),
    ...(options.friendId !== undefined ? { friendId: options.friendId } : {}),
    displayName: options.displayName,
    kind: options.kind ?? "unknown",
    knownVia: "unknown",
    capabilityEnvelope: buildMeetingCapabilityEnvelope("stranger"),
    style: {
      summary: NEUTRAL_STYLE.summary,
      preferences: {},
      notes: {},
    },
  }
}

function normalizeOptionalId(value?: string): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

/**
 * Resolve an authenticated live meeting speaker ID within an optional room
 * context into effective trust tier, low-latency style summary, and capability
 * envelope. Pure read: never mutates the store, never accepts voiceprints, and
 * fails closed to `"stranger"` for unknown, unverified, cross-tenant, revoked,
 * or agent-peer speakers.
 */
export async function resolveSpeaker(
  store: FriendStore,
  input: ResolveSpeakerInput,
): Promise<ResolveSpeakerResult> {
  const externalId = input.externalId.trim()
  const displayName = input.displayName?.trim() || externalId || "Unknown"
  const tenantId = normalizeOptionalId(input.tenantId)
  const homeTenantId = normalizeOptionalId(input.homeTenantId)
  const groupExternalId = normalizeOptionalId(input.groupExternalId)
  const channel: Channel = input.channel ?? "voice"

  const finish = (result: ResolveSpeakerResult): ResolveSpeakerResult => {
    emitNervesEvent({
      component: "friends",
      event: "friends.speaker_resolved",
      message: "resolved live meeting speaker",
      meta: {
        resolved: result.resolved,
        authenticated: result.authenticated,
        effectiveTrustLevel: result.effectiveTrustLevel,
        reason: result.reason,
        hasRoom: groupExternalId !== undefined,
      },
    })
    return result
  }

  if (!isIdentityProvider(input.provider) || externalId.length === 0) {
    return finish(
      strangerFallback({
        authenticated: false,
        reason: "invalid_identity",
        displayName,
        roomTrustCeiling: input.roomCeiling,
      }),
    )
  }

  if (
    input.authenticated === false ||
    (input.identitySource !== undefined && input.identitySource !== "platform_verified")
  ) {
    return finish(
      strangerFallback({
        authenticated: false,
        reason: "unverified_speaker_identity",
        displayName,
        roomTrustCeiling: input.roomCeiling,
      }),
    )
  }

  if (input.provider === "a2a-agent" || input.participantType === "agent_peer") {
    return finish(
      strangerFallback({
        authenticated: true,
        reason: "agent_peer_not_elevated",
        displayName,
        kind: "agent",
        roomTrustCeiling: input.roomCeiling,
      }),
    )
  }

  if (input.participantType !== undefined && input.participantType !== "internal") {
    return finish(
      strangerFallback({
        authenticated: input.participantType !== "anonymous",
        reason: "external_or_untrusted_participant",
        displayName,
        roomTrustCeiling: input.roomCeiling,
      }),
    )
  }

  if (homeTenantId !== undefined && tenantId !== homeTenantId) {
    return finish(
      strangerFallback({
        authenticated: true,
        reason: "tenant_mismatch",
        displayName,
        roomTrustCeiling: input.roomCeiling,
      }),
    )
  }

  const friend = await store.findByExternalId(input.provider, externalId, tenantId)
  if (!friend) {
    return finish(
      strangerFallback({
        authenticated: true,
        reason: "unknown_speaker",
        displayName,
        roomTrustCeiling: input.roomCeiling,
      }),
    )
  }

  const standing = evaluateFriendStanding(friend)
  if (standing.blockedReason !== undefined) {
    return finish(
      strangerFallback({
        authenticated: true,
        reason: standing.blockedReason,
        displayName: friend.name,
        kind: friend.kind ?? "human",
        friendId: friend.id,
        speakerTrustLevel: friend.trustLevel ?? "stranger",
        roomTrustCeiling: input.roomCeiling,
      }),
    )
  }

  let roomTrustCeiling: TrustLevel | undefined = input.roomCeiling
  let inRoom: boolean | undefined
  let knownVia: "direct" | "group_only" | "unknown" = "direct"

  if (groupExternalId !== undefined) {
    const room = await resolveRoom(store, groupExternalId, channel)
    const membership = room.members.find((m) => m.friend.id === friend.id)
    inRoom = membership !== undefined
    if (membership) {
      knownVia = membership.knownVia
    }
    if (room.members.length > 0) {
      let persistedCeiling: TrustLevel = "family"
      for (const member of room.members) {
        persistedCeiling = minTrustLevel(persistedCeiling, evaluateFriendStanding(member.friend).trustLevel)
      }
      roomTrustCeiling =
        roomTrustCeiling !== undefined
          ? minTrustLevel(roomTrustCeiling, persistedCeiling)
          : persistedCeiling
    }
  }

  const speakerTrustLevel = standing.trustLevel
  const effectiveTrustLevel =
    roomTrustCeiling !== undefined
      ? minTrustLevel(speakerTrustLevel, roomTrustCeiling)
      : speakerTrustLevel

  const reason: SpeakerResolutionReason =
    effectiveTrustLevel !== speakerTrustLevel
      ? "clamped_by_room_ceiling"
      : inRoom === true
        ? "verified_room_member"
        : "verified_direct"

  const nowMs = (input.now ?? new Date()).getTime()
  const style = extractSpeakerStyle(friend, effectiveTrustLevel, nowMs)

  return finish({
    resolved: true,
    authenticated: true,
    fallbackToStranger: effectiveTrustLevel === "stranger",
    reason,
    speakerTrustLevel,
    effectiveTrustLevel,
    ...(roomTrustCeiling !== undefined ? { roomTrustCeiling } : {}),
    friendId: friend.id,
    displayName: friend.name,
    kind: friend.kind ?? "human",
    knownVia,
    ...(inRoom !== undefined ? { inRoom } : {}),
    capabilityEnvelope: buildMeetingCapabilityEnvelope(effectiveTrustLevel),
    style,
  })
}

function participantKey(p: EvaluatedMeetingParticipant): string {
  return `${p.provider}:${p.externalId}:${p.tenantId ?? ""}`
}

async function evaluateRosterParticipant(
  store: FriendStore,
  participant: MeetingRosterParticipant,
  homeTenantId?: string,
): Promise<EvaluatedMeetingParticipant> {
  const externalId = participant.externalId.trim()
  const tenantId = normalizeOptionalId(participant.tenantId)
  const displayName = participant.displayName?.trim() || externalId || "Unknown"
  const participantType: MeetingParticipantType = participant.participantType ?? "unknown"

  const base = {
    provider: participant.provider,
    externalId,
    displayName,
    ...(tenantId !== undefined ? { tenantId } : {}),
    participantType,
  }

  if (!isIdentityProvider(participant.provider) || externalId.length === 0) {
    return {
      ...base,
      authenticated: false,
      effectiveTrustLevel: "stranger",
      externalOrUntrusted: true,
      reason: "invalid_identity",
    }
  }

  if (
    participant.authenticated === false ||
    (participant.identitySource !== undefined && participant.identitySource !== "platform_verified")
  ) {
    return {
      ...base,
      authenticated: false,
      effectiveTrustLevel: "stranger",
      externalOrUntrusted: true,
      reason: "unverified_speaker_identity",
    }
  }

  if (participant.provider === "a2a-agent" || participantType === "agent_peer") {
    return {
      ...base,
      authenticated: true,
      effectiveTrustLevel: "stranger",
      externalOrUntrusted: true,
      reason: "agent_peer_not_elevated",
    }
  }

  if (participantType !== "internal") {
    return {
      ...base,
      authenticated: participantType !== "anonymous",
      effectiveTrustLevel: "stranger",
      externalOrUntrusted: true,
      reason: "external_or_untrusted_participant",
    }
  }

  if (homeTenantId !== undefined && tenantId !== homeTenantId) {
    return {
      ...base,
      authenticated: true,
      effectiveTrustLevel: "stranger",
      externalOrUntrusted: true,
      reason: "tenant_mismatch",
    }
  }

  const friend = await store.findByExternalId(participant.provider, externalId, tenantId)
  if (!friend) {
    return {
      ...base,
      authenticated: true,
      effectiveTrustLevel: "stranger",
      externalOrUntrusted: false,
      reason: "unknown_speaker",
    }
  }

  const standing = evaluateFriendStanding(friend)
  return {
    ...base,
    displayName: friend.name,
    authenticated: true,
    effectiveTrustLevel: standing.trustLevel,
    friendId: friend.id,
    externalOrUntrusted: friend.kind === "agent",
    reason: standing.blockedReason ?? "verified_direct",
  }
}

function ceilingForRoster(participants: readonly EvaluatedMeetingParticipant[]): TrustLevel {
  if (participants.length === 0) return "stranger"
  let ceiling: TrustLevel = "family"
  for (const participant of participants) {
    ceiling = minTrustLevel(ceiling, participant.effectiveTrustLevel)
  }
  return ceiling
}

/**
 * Evaluate a live meeting roster transition from `previousRoster` to
 * `currentRoster`. Computes exact room trust ceilings before & after, emits
 * `ceiling_dropped` and `requires_voice_session_reset` when lower-trust or
 * external participants join mid-call (so a live realtime WebSocket session
 * drops KV cache and reconnects with stripped tools), and refuses re-elevation
 * unless `rosterVerified` is confirmed.
 */
export async function evaluateMeetingTransition(
  store: FriendStore,
  input: EvaluateMeetingTransitionInput,
): Promise<EvaluateMeetingTransitionResult> {
  const homeTenantId = normalizeOptionalId(input.homeTenantId)
  const groupExternalId = normalizeOptionalId(input.groupExternalId)
  const channel: Channel = input.channel ?? "voice"
  const rosterVerified = input.rosterVerified !== false

  const previousParticipants = await Promise.all(
    input.previousRoster.map((participant) =>
      evaluateRosterParticipant(store, participant, homeTenantId),
    ),
  )
  const currentParticipants = await Promise.all(
    input.currentRoster.map((participant) =>
      evaluateRosterParticipant(store, participant, homeTenantId),
    ),
  )

  const ceilingBefore = ceilingForRoster(previousParticipants)
  const rawCeilingAfter = ceilingForRoster(currentParticipants)
  const ceilingAfter: TrustLevel = rosterVerified ? rawCeilingAfter : "stranger"

  const ceilingDropped = TRUST_RANK[ceilingAfter] < TRUST_RANK[ceilingBefore]
  const hadExternalBefore = previousParticipants.some((p) => p.externalOrUntrusted)
  const hasExternalNow = currentParticipants.some((p) => p.externalOrUntrusted)
  const externalJoined = previousParticipants.length > 0 && !hadExternalBefore && hasExternalNow

  let activeScopesBefore: string[] | undefined
  let activeScopesAfter: string[] | undefined
  let droppedScopes: string[] | undefined
  let scopesDropped = false
  let unapprovedExternalParticipants: UnapprovedRoomParticipant[] | undefined

  if (input.roomGrants !== undefined && groupExternalId !== undefined) {
    const beforeEval = await evaluateRoomScopes(store, input.roomGrants, {
      roomId: groupExternalId,
      roster: input.previousRoster,
      homeTenantId,
      rosterVerified: true,
      now: input.now,
    })
    const afterEval = await evaluateRoomScopes(store, input.roomGrants, {
      roomId: groupExternalId,
      roster: input.currentRoster,
      homeTenantId,
      rosterVerified,
      now: input.now,
    })
    activeScopesBefore = beforeEval.activeScopes
    activeScopesAfter = afterEval.activeScopes
    const afterSet = new Set(activeScopesAfter)
    droppedScopes = activeScopesBefore.filter((scope) => !afterSet.has(scope))
    scopesDropped = droppedScopes.length > 0
    unapprovedExternalParticipants = afterEval.unapprovedExternalParticipants
  }

  const resetReasons: VoiceSessionResetReason[] = []
  if (ceilingDropped) resetReasons.push("ceiling_dropped")
  if (externalJoined) resetReasons.push("external_participant_joined")
  if (scopesDropped) resetReasons.push("room_scope_invalidated")

  const requiresVoiceSessionReset = resetReasons.length > 0
  const reElevationBlocked =
    !rosterVerified && TRUST_RANK[rawCeilingAfter] > TRUST_RANK[ceilingBefore]
  const reElevationConfirmed =
    rosterVerified && TRUST_RANK[ceilingAfter] > TRUST_RANK[ceilingBefore]

  const direction: MeetingTransitionDirection =
    ceilingDropped || scopesDropped
      ? "downgraded"
      : TRUST_RANK[ceilingAfter] > TRUST_RANK[ceilingBefore]
        ? "elevated"
        : "unchanged"

  const previousKeys = new Set(previousParticipants.map(participantKey))
  const currentKeys = new Set(currentParticipants.map(participantKey))
  const joined = currentParticipants.filter((p) => !previousKeys.has(participantKey(p)))
  const left = previousParticipants.filter((p) => !currentKeys.has(participantKey(p)))

  const result: EvaluateMeetingTransitionResult = {
    ...(groupExternalId !== undefined ? { groupExternalId } : {}),
    channel,
    ceiling_before: ceilingBefore,
    ceiling_after: ceilingAfter,
    ceiling_dropped: ceilingDropped,
    requires_voice_session_reset: requiresVoiceSessionReset,
    reset_reasons: resetReasons,
    direction,
    roster_verified: rosterVerified,
    re_elevation_confirmed: reElevationConfirmed,
    re_elevation_blocked: reElevationBlocked,
    joined,
    left,
    previous_participants: previousParticipants,
    current_participants: currentParticipants,
    capability_envelope: buildMeetingCapabilityEnvelope(ceilingAfter, activeScopesAfter),
    previous_capability_envelope: buildMeetingCapabilityEnvelope(ceilingBefore, activeScopesBefore),
    ...(activeScopesBefore !== undefined ? { active_scopes_before: activeScopesBefore } : {}),
    ...(activeScopesAfter !== undefined ? { active_scopes_after: activeScopesAfter } : {}),
    ...(droppedScopes !== undefined ? { scopes_dropped: scopesDropped, dropped_scopes: droppedScopes } : {}),
    ...(unapprovedExternalParticipants !== undefined
      ? { unapproved_external_participants: unapprovedExternalParticipants }
      : {}),
  }

  emitNervesEvent({
    component: "friends",
    event: "friends.meeting_transition_evaluated",
    message: "evaluated live meeting roster transition",
    meta: {
      ceilingBefore,
      ceilingAfter,
      ceilingDropped,
      requiresVoiceSessionReset,
      direction,
      rosterVerified,
      joinedCount: joined.length,
      leftCount: left.length,
    },
  })

  return result
}
