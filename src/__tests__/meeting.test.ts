import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { performance } from "node:perf_hooks"

import {
  FileFriendStore,
  buildMeetingCapabilityEnvelope,
  evaluateMeetingTransition,
  isMeetingParticipantType,
  isSpeakerIdentitySource,
  resolveSpeaker,
} from "../index"
import type { FriendRecord, FriendStore, IdentityProvider } from "../index"

const NOW = "2026-12-09T08:00:00.000Z"
const TENANT = "tenant-contoso"
const ROOM = "group:teams-sync;+;m1"
const REPO_ROOT = join(__dirname, "..", "..")

class MemoryStore implements FriendStore {
  readonly records = new Map<string, FriendRecord>()
  constructor(initial: FriendRecord[] = []) {
    for (const r of initial) this.records.set(r.id, r)
  }
  async get(id: string) {
    return this.records.get(id) ?? null
  }
  async put(id: string, record: FriendRecord) {
    this.records.set(id, record)
  }
  async delete(id: string) {
    this.records.delete(id)
  }
  async findByExternalId(provider: string, externalId: string, tenantId?: string) {
    for (const r of this.records.values()) {
      const hit = r.externalIds.some(
        (e) =>
          e.provider === provider &&
          e.externalId === externalId &&
          (tenantId === undefined || e.tenantId === tenantId),
      )
      if (hit) return r
    }
    return null
  }
  async listAll() {
    return Array.from(this.records.values())
  }
}

function makeFriend(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "f-1",
    name: "Sam",
    role: "friend",
    trustLevel: "friend",
    admissionState: "active",
    kind: "human",
    connections: [],
    externalIds: [
      { provider: "aad" as IdentityProvider, externalId: "entra-sam", tenantId: TENANT, linkedAt: NOW },
    ],
    tenantMemberships: [TENANT],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: NOW,
    updatedAt: NOW,
    schemaVersion: 1,
    ...overrides,
  }
}

describe("meeting type guards and capability envelopes", () => {
  it("validates MeetingParticipantType and SpeakerIdentitySource unions", () => {
    for (const t of ["internal", "external_guest", "federated", "anonymous", "agent_peer", "unknown"]) {
      expect(isMeetingParticipantType(t)).toBe(true)
    }
    expect(isMeetingParticipantType("guest")).toBe(false)
    expect(isMeetingParticipantType(42)).toBe(false)

    for (const s of ["platform_verified", "voiceprint", "unverified"]) {
      expect(isSpeakerIdentitySource(s)).toBe(true)
    }
    expect(isSpeakerIdentitySource("biometric")).toBe(false)
    expect(isSpeakerIdentitySource(null)).toBe(false)
  })

  it("maps each trust ceiling to a deterministic capability and memory envelope", () => {
    const family = buildMeetingCapabilityEnvelope("family")
    expect(family.toolTier).toBe("internal_full")
    expect(family.memoryScope).toBe("owner_and_shared")
    expect(family.allowPrivateMemory).toBe(true)
    expect(family.allowInternalTools).toBe(true)
    expect(family.restrictedCapabilities).toEqual([])

    const friend = buildMeetingCapabilityEnvelope("friend")
    expect(friend.toolTier).toBe("internal_team")
    expect(friend.memoryScope).toBe("shared_team")
    expect(friend.allowPrivateMemory).toBe(false)
    expect(friend.allowInternalTools).toBe(true)
    expect(friend.restrictedCapabilities).toContain("memory.owner_read")

    const acq = buildMeetingCapabilityEnvelope("acquaintance")
    expect(acq.toolTier).toBe("group_safe")
    expect(acq.memoryScope).toBe("meeting_public_and_group")
    expect(acq.allowInternalTools).toBe(false)
    expect(acq.internalContextPermitted).toBe(false)

    const stranger = buildMeetingCapabilityEnvelope("stranger")
    expect(stranger.toolTier).toBe("guest_safe")
    expect(stranger.memoryScope).toBe("meeting_public_only")
    expect(stranger.allowedCapabilities).toEqual(["meeting.converse"])
    expect(stranger.allowInternalTools).toBe(false)
  })
})

describe("resolveSpeaker", () => {
  it("resolves an authenticated internal speaker with active style preferences and first-party notes", async () => {
    const sam = makeFriend({
      id: "f-sam",
      name: "Sam",
      trustLevel: "friend",
      relationshipPolicy: {
        schemaVersion: 1,
        version: 2,
        preferences: {
          tone: { value: "direct", provenance: "stated", version: 1, source: "teams" },
          verbosity: { value: "concise", provenance: "stated", version: 1, source: "teams", expiresAt: "2099-01-01T00:00:00.000Z" },
          stalePref: { value: "ignored", provenance: "observed", version: 1, source: "old", expiresAt: "2020-01-01T00:00:00.000Z" },
        },
      },
      notes: {
        communication_style: { value: "Skip preamble; lead with blockers", savedAt: NOW },
        tone: { value: "   ", savedAt: NOW },
        private_medical: { value: "must not be extracted", savedAt: NOW },
      },
      importedNotes: {
        "peer-agent": {
          style: { value: "imported must not leak", importedAt: NOW },
        },
      },
    })
    const store = new MemoryStore([sam])

    const result = await resolveSpeaker(store, {
      provider: "aad",
      externalId: "entra-sam",
      tenantId: TENANT,
      homeTenantId: TENANT,
      identitySource: "platform_verified",
      participantType: "internal",
      now: new Date("2026-12-09T09:00:00.000Z"),
    })

    expect(result.resolved).toBe(true)
    expect(result.authenticated).toBe(true)
    expect(result.fallbackToStranger).toBe(false)
    expect(result.reason).toBe("verified_direct")
    expect(result.effectiveTrustLevel).toBe("friend")
    expect(result.friendId).toBe("f-sam")
    expect(result.kind).toBe("human")
    expect(result.knownVia).toBe("direct")
    expect(result.style.preferences).toEqual({ tone: "direct", verbosity: "concise" })
    expect(result.style.notes).toEqual({ communication_style: "Skip preamble; lead with blockers" })
    expect(result.style.summary).toContain("Sam (friend):")
    expect(result.style.summary).toContain("Skip preamble")
    expect(result.style.summary).not.toContain("must not")
    expect(result.capabilityEnvelope.toolTier).toBe("internal_team")
  })

  it("caps very long style summaries and provides a clean default when no style data exists", async () => {
    const verbose = makeFriend({
      id: "f-long",
      name: "Jordan",
      kind: undefined,
      notes: {
        communication_style: { value: "x".repeat(300), savedAt: NOW },
      },
    })
    const minimal = makeFriend({
      id: "f-min",
      name: "Taylor",
      externalIds: [{ provider: "aad", externalId: "entra-taylor", linkedAt: NOW }],
    })
    const store = new MemoryStore([verbose, minimal])

    const longRes = await resolveSpeaker(store, { provider: "aad", externalId: "entra-sam", tenantId: TENANT })
    expect(longRes.style.summary.length).toBe(240)
    expect(longRes.style.summary.endsWith("…")).toBe(true)
    expect(longRes.kind).toBe("human")

    const minRes = await resolveSpeaker(store, { provider: "aad", externalId: "entra-taylor" })
    expect(minRes.style.summary).toBe("Taylor (friend): standard internal style")
  })

  it("fails closed to stranger for invalid, unverified, voiceprint, external, cross-tenant, agent, revoked, or unknown speakers", async () => {
    const revoked = makeFriend({
      id: "f-revoked",
      name: "RevokedUser",
      trustLevel: "family",
      admissionState: "revoked",
      kind: undefined,
      externalIds: [{ provider: "aad", externalId: "entra-revoked", tenantId: TENANT, linkedAt: NOW }],
    })
    const resetPending = makeFriend({
      id: "f-reset",
      name: "ResetUser",
      trustLevel: undefined,
      trustReset: { at: NOW, reason: "did_changed", previousTrust: "friend" },
      externalIds: [{ provider: "aad", externalId: "entra-reset", tenantId: TENANT, linkedAt: NOW }],
    })
    const storedAgent = makeFriend({
      id: "f-agent",
      name: "BotPeer",
      kind: "agent",
      trustLevel: "family",
      externalIds: [{ provider: "aad", externalId: "entra-bot", tenantId: TENANT, linkedAt: NOW }],
    })
    const untrustedRecord = makeFriend({
      id: "f-stranger",
      name: "ColdUser",
      trustLevel: undefined,
      externalIds: [{ provider: "aad", externalId: "entra-cold", tenantId: TENANT, linkedAt: NOW }],
    })
    const store = new MemoryStore([revoked, resetPending, storedAgent, untrustedRecord])

    const invalidProv = await resolveSpeaker(store, { provider: "not-a-provider", externalId: "x" })
    expect(invalidProv.reason).toBe("invalid_identity")
    expect(invalidProv.effectiveTrustLevel).toBe("stranger")
    expect(invalidProv.displayName).toBe("x")

    const blankId = await resolveSpeaker(store, { provider: "aad", externalId: "   ", roomCeiling: "friend" })
    expect(blankId.reason).toBe("invalid_identity")
    expect(blankId.displayName).toBe("Unknown")
    expect(blankId.roomTrustCeiling).toBe("friend")

    const unauth = await resolveSpeaker(store, { provider: "aad", externalId: "entra-sam", authenticated: false })
    expect(unauth.reason).toBe("unverified_speaker_identity")
    expect(unauth.authenticated).toBe(false)

    const voiceprint = await resolveSpeaker(store, { provider: "aad", externalId: "entra-sam", identitySource: "voiceprint" })
    expect(voiceprint.reason).toBe("unverified_speaker_identity")

    const a2a = await resolveSpeaker(store, { provider: "a2a-agent", externalId: "did:key:z1" })
    expect(a2a.reason).toBe("agent_peer_not_elevated")
    expect(a2a.kind).toBe("agent")

    const agentType = await resolveSpeaker(store, { provider: "aad", externalId: "entra-sam", participantType: "agent_peer" })
    expect(agentType.reason).toBe("agent_peer_not_elevated")

    const guest = await resolveSpeaker(store, { provider: "aad", externalId: "entra-g", participantType: "external_guest" })
    expect(guest.reason).toBe("external_or_untrusted_participant")
    expect(guest.authenticated).toBe(true)

    const anon = await resolveSpeaker(store, { provider: "aad", externalId: "anon-1", participantType: "anonymous" })
    expect(anon.reason).toBe("external_or_untrusted_participant")
    expect(anon.authenticated).toBe(false)

    const tenantMismatch = await resolveSpeaker(store, {
      provider: "aad",
      externalId: "entra-sam",
      tenantId: "other-tenant",
      homeTenantId: TENANT,
    })
    expect(tenantMismatch.reason).toBe("tenant_mismatch")

    const unknown = await resolveSpeaker(store, { provider: "aad", externalId: "entra-404", displayName: "Caller 404" })
    expect(unknown.reason).toBe("unknown_speaker")
    expect(unknown.resolved).toBe(false)
    expect(unknown.displayName).toBe("Caller 404")

    const revRes = await resolveSpeaker(store, { provider: "aad", externalId: "entra-revoked", tenantId: TENANT })
    expect(revRes.reason).toBe("admission_not_active")
    expect(revRes.resolved).toBe(true)
    expect(revRes.kind).toBe("human")
    expect(revRes.effectiveTrustLevel).toBe("stranger")

    const resetRes = await resolveSpeaker(store, { provider: "aad", externalId: "entra-reset", tenantId: TENANT })
    expect(resetRes.reason).toBe("trust_reset_pending")
    expect(resetRes.speakerTrustLevel).toBe("stranger")

    const agentRes = await resolveSpeaker(store, { provider: "aad", externalId: "entra-bot", tenantId: TENANT })
    expect(agentRes.reason).toBe("agent_peer_not_elevated")
    expect(agentRes.kind).toBe("agent")

    const coldRes = await resolveSpeaker(store, { provider: "aad", externalId: "entra-cold", tenantId: TENANT })
    expect(coldRes.resolved).toBe(true)
    expect(coldRes.fallbackToStranger).toBe(true)
    expect(coldRes.effectiveTrustLevel).toBe("stranger")
    expect(coldRes.style.preferences).toEqual({})
  })

  it("clamps effective trust against room membership ceiling and explicit roomCeiling", async () => {
    const ari = makeFriend({
      id: "f-ari",
      name: "Ari",
      trustLevel: "family",
      externalIds: [
        { provider: "aad", externalId: "entra-ari", tenantId: TENANT, linkedAt: NOW },
        { provider: "aad", externalId: ROOM, linkedAt: NOW },
      ],
    })
    const sam = makeFriend({
      id: "f-sam",
      name: "Sam",
      trustLevel: "friend",
      externalIds: [
        { provider: "aad", externalId: "entra-sam", tenantId: TENANT, linkedAt: NOW },
        { provider: "aad", externalId: ROOM, linkedAt: NOW },
      ],
    })
    const guestInRoom = makeFriend({
      id: "f-guest",
      name: "Guest",
      trustLevel: "stranger",
      externalIds: [{ provider: "aad", externalId: "group:guest-room", linkedAt: NOW }],
    })
    const outsider = makeFriend({
      id: "f-out",
      name: "Outsider",
      trustLevel: "family",
      externalIds: [{ provider: "aad", externalId: "entra-out", tenantId: TENANT, linkedAt: NOW }],
    })
    const store = new MemoryStore([ari, sam, guestInRoom, outsider])

    // Ari (family) in room with Sam (friend) -> clamped to friend
    const ariInRoom = await resolveSpeaker(store, {
      provider: "aad",
      externalId: "entra-ari",
      tenantId: TENANT,
      groupExternalId: ROOM,
    })
    expect(ariInRoom.inRoom).toBe(true)
    expect(ariInRoom.speakerTrustLevel).toBe("family")
    expect(ariInRoom.roomTrustCeiling).toBe("friend")
    expect(ariInRoom.effectiveTrustLevel).toBe("friend")
    expect(ariInRoom.reason).toBe("clamped_by_room_ceiling")

    // Sam (friend) in room with Ari (family) -> not clamped (stays friend, verified_room_member)
    const samInRoom = await resolveSpeaker(store, {
      provider: "aad",
      externalId: "entra-sam",
      tenantId: TENANT,
      groupExternalId: ROOM,
    })
    expect(samInRoom.inRoom).toBe(true)
    expect(samInRoom.effectiveTrustLevel).toBe("friend")
    expect(samInRoom.reason).toBe("verified_room_member")

    // Combining room + explicit stricter roomCeiling clamps to the stricter one
    const samClampedExplicit = await resolveSpeaker(store, {
      provider: "aad",
      externalId: "entra-sam",
      tenantId: TENANT,
      groupExternalId: ROOM,
      roomCeiling: "stranger",
    })
    expect(samClampedExplicit.roomTrustCeiling).toBe("stranger")
    expect(samClampedExplicit.effectiveTrustLevel).toBe("stranger")
    expect(samClampedExplicit.reason).toBe("clamped_by_room_ceiling")

    // Speaker not in room when room has members -> inRoom false, still clamped by room ceiling
    const outsiderCheck = await resolveSpeaker(store, {
      provider: "aad",
      externalId: "entra-out",
      tenantId: TENANT,
      groupExternalId: "group:guest-room",
    })
    expect(outsiderCheck.inRoom).toBe(false)
    expect(outsiderCheck.roomTrustCeiling).toBe("stranger")
    expect(outsiderCheck.effectiveTrustLevel).toBe("stranger")

    // Empty room leaves roomTrustCeiling undefined when no explicit roomCeiling is given
    const emptyRoomCheck = await resolveSpeaker(store, {
      provider: "aad",
      externalId: "entra-ari",
      tenantId: TENANT,
      groupExternalId: "group:empty-room",
    })
    expect(emptyRoomCheck.inRoom).toBe(false)
    expect(emptyRoomCheck.roomTrustCeiling).toBeUndefined()
    expect(emptyRoomCheck.effectiveTrustLevel).toBe("family")
  })

  it("round-trips against a real FileFriendStore well under the 300ms voice budget", async () => {
    const dir = mkdtempSync(join(REPO_ROOT, ".friends-meeting-test-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      await store.put("f-sam", makeFriend({
        id: "f-sam",
        name: "Sam",
        trustLevel: "friend",
        admissionState: "active",
        relationshipPolicy: {
          schemaVersion: 1,
          version: 1,
          preferences: { tone: { value: "direct", provenance: "stated", version: 1, source: "teams" } },
        },
      }))
      const t0 = performance.now()
      const res = await resolveSpeaker(store, {
        provider: "aad",
        externalId: "entra-sam",
        tenantId: TENANT,
        homeTenantId: TENANT,
      })
      const elapsed = performance.now() - t0
      expect(res.resolved).toBe(true)
      expect(res.effectiveTrustLevel).toBe("friend")
      expect(elapsed).toBeLessThan(300)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("evaluateMeetingTransition", () => {
  const ari = makeFriend({
    id: "f-ari",
    name: "Ari",
    trustLevel: "family",
    externalIds: [{ provider: "aad", externalId: "entra-ari", tenantId: TENANT, linkedAt: NOW }],
  })
  const sam = makeFriend({
    id: "f-sam",
    name: "Sam",
    trustLevel: "friend",
    externalIds: [{ provider: "aad", externalId: "entra-sam", tenantId: TENANT, linkedAt: NOW }],
  })
  const acq = makeFriend({
    id: "f-acq",
    name: "Dana",
    trustLevel: "acquaintance",
    externalIds: [{ provider: "aad", externalId: "entra-dana", tenantId: TENANT, linkedAt: NOW }],
  })
  const storedAgent = makeFriend({
    id: "f-bot",
    name: "MeetingBot",
    kind: "agent",
    trustLevel: "family",
    externalIds: [{ provider: "aad", externalId: "entra-bot", tenantId: TENANT, linkedAt: NOW }],
  })

  const ariP = { provider: "aad", externalId: "entra-ari", tenantId: TENANT, participantType: "internal" as const, authenticated: true }
  const samP = { provider: "aad", externalId: "entra-sam", tenantId: TENANT, participantType: "internal" as const, authenticated: true }
  const acqP = { provider: "aad", externalId: "entra-dana", tenantId: TENANT, participantType: "internal" as const, authenticated: true }
  const guestP = { provider: "aad", externalId: "entra-guest", tenantId: "tenant-ext", displayName: "ExtGuest", participantType: "external_guest" as const, authenticated: true }

  it("emits ceiling_dropped and requires_voice_session_reset when an external guest or lower-trust participant joins", async () => {
    const store = new MemoryStore([ari, sam, acq])

    // Empty -> [Ari, Sam] elevates cleanly without reset
    const start = await evaluateMeetingTransition(store, {
      previousRoster: [],
      currentRoster: [ariP, samP],
      homeTenantId: TENANT,
      groupExternalId: ROOM,
    })
    expect(start.ceiling_before).toBe("stranger")
    expect(start.ceiling_after).toBe("friend")
    expect(start.ceiling_dropped).toBe(false)
    expect(start.requires_voice_session_reset).toBe(false)
    expect(start.direction).toBe("elevated")
    expect(start.re_elevation_confirmed).toBe(true)
    expect(start.groupExternalId).toBe(ROOM)

    // [Ari, Sam] -> [Ari, Sam, Dana(acquaintance)] drops ceiling and requires reset
    const acqJoin = await evaluateMeetingTransition(store, {
      previousRoster: [ariP, samP],
      currentRoster: [ariP, samP, acqP],
      homeTenantId: TENANT,
    })
    expect(acqJoin.ceiling_before).toBe("friend")
    expect(acqJoin.ceiling_after).toBe("acquaintance")
    expect(acqJoin.ceiling_dropped).toBe(true)
    expect(acqJoin.requires_voice_session_reset).toBe(true)
    expect(acqJoin.reset_reasons).toEqual(["ceiling_dropped"])
    expect(acqJoin.direction).toBe("downgraded")

    // [Ari, Sam] -> [Ari, Sam, ExternalGuest] drops to stranger and resets with both reasons
    const guestJoin = await evaluateMeetingTransition(store, {
      previousRoster: [ariP, samP],
      currentRoster: [ariP, samP, guestP],
      homeTenantId: TENANT,
    })
    expect(guestJoin.ceiling_before).toBe("friend")
    expect(guestJoin.ceiling_after).toBe("stranger")
    expect(guestJoin.ceiling_dropped).toBe(true)
    expect(guestJoin.requires_voice_session_reset).toBe(true)
    expect(guestJoin.reset_reasons).toEqual(["ceiling_dropped", "external_participant_joined"])
    expect(guestJoin.joined.map((p) => p.externalId)).toEqual(["entra-guest"])
    expect(guestJoin.capability_envelope.toolTier).toBe("guest_safe")
  })

  it("forces voice session reset when an external participant joins an already-stranger internal call", async () => {
    const store = new MemoryStore([ari])
    const unknownInternal = { provider: "aad", externalId: "entra-unknown-emp", tenantId: TENANT, participantType: "internal" as const }
    const res = await evaluateMeetingTransition(store, {
      previousRoster: [ariP, unknownInternal],
      currentRoster: [ariP, unknownInternal, guestP],
      homeTenantId: TENANT,
    })
    expect(res.ceiling_before).toBe("stranger")
    expect(res.ceiling_after).toBe("stranger")
    expect(res.ceiling_dropped).toBe(false)
    expect(res.requires_voice_session_reset).toBe(true)
    expect(res.reset_reasons).toEqual(["external_participant_joined"])
    expect(res.direction).toBe("unchanged")
  })

  it("blocks re-elevation when rosterVerified is false and allows clean recovery only when confirmed", async () => {
    const store = new MemoryStore([ari, sam])

    // Guest leaves, but rosterVerified is false -> blocked
    const blocked = await evaluateMeetingTransition(store, {
      previousRoster: [ariP, samP, guestP],
      currentRoster: [ariP, samP],
      homeTenantId: TENANT,
      rosterVerified: false,
    })
    expect(blocked.ceiling_before).toBe("stranger")
    expect(blocked.ceiling_after).toBe("stranger")
    expect(blocked.re_elevation_blocked).toBe(true)
    expect(blocked.re_elevation_confirmed).toBe(false)
    expect(blocked.direction).toBe("unchanged")

    // Active internal call becomes unverified -> fails closed and requires reset
    const lostVerify = await evaluateMeetingTransition(store, {
      previousRoster: [ariP, samP],
      currentRoster: [ariP, samP],
      homeTenantId: TENANT,
      rosterVerified: false,
    })
    expect(lostVerify.ceiling_after).toBe("stranger")
    expect(lostVerify.ceiling_dropped).toBe(true)
    expect(lostVerify.requires_voice_session_reset).toBe(true)

    // Guest leaves with fresh verified internal roster -> recovers to friend
    const recovered = await evaluateMeetingTransition(store, {
      previousRoster: [ariP, samP, guestP],
      currentRoster: [ariP, samP],
      homeTenantId: TENANT,
      rosterVerified: true,
    })
    expect(recovered.ceiling_before).toBe("stranger")
    expect(recovered.ceiling_after).toBe("friend")
    expect(recovered.re_elevation_confirmed).toBe(true)
    expect(recovered.re_elevation_blocked).toBe(false)
    expect(recovered.ceiling_dropped).toBe(false)
    expect(recovered.requires_voice_session_reset).toBe(false)
    expect(recovered.left.map((p) => p.externalId)).toEqual(["entra-guest"])
  })

  it("fails closed across every untrusted roster participant shape", async () => {
    const store = new MemoryStore([ari, storedAgent])
    const res = await evaluateMeetingTransition(store, {
      previousRoster: [],
      currentRoster: [
        { provider: "bogus", externalId: "" },
        { provider: "aad", externalId: "u1", authenticated: false, participantType: "internal" },
        { provider: "aad", externalId: "u2", identitySource: "voiceprint", participantType: "internal" },
        { provider: "a2a-agent", externalId: "did:key:zBot", participantType: "internal" },
        { provider: "aad", externalId: "u3", participantType: "anonymous" },
        { provider: "aad", externalId: "u4" }, // omitted participantType -> unknown
        { provider: "aad", externalId: "entra-ari", tenantId: "wrong-tenant", participantType: "internal" },
        { provider: "aad", externalId: "entra-bot", tenantId: TENANT, participantType: "internal" },
      ],
      homeTenantId: TENANT,
      channel: "teams",
    })
    expect(res.channel).toBe("teams")
    expect(res.ceiling_after).toBe("stranger")
    expect(res.current_participants.map((p) => p.reason)).toEqual([
      "invalid_identity",
      "unverified_speaker_identity",
      "unverified_speaker_identity",
      "agent_peer_not_elevated",
      "external_or_untrusted_participant",
      "external_or_untrusted_participant",
      "tenant_mismatch",
      "agent_peer_not_elevated",
    ])
    expect(res.current_participants[0].displayName).toBe("Unknown")
    expect(res.current_participants[4].authenticated).toBe(false)
    expect(res.current_participants[7].externalOrUntrusted).toBe(true)
  })
})
