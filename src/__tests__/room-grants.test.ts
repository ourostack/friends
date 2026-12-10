import { describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  FileFriendStore,
  FileRoomGrantStore,
  MAX_ROOM_GRANT_TTL_SECONDS,
  MemoryAuditSink,
  buildMeetingCapabilityEnvelope,
  evaluateMeetingTransition,
  evaluateRoomScopes,
  evaluateRoomScopesPure,
  grantRoomScope,
  isGrantableRoomScope,
  isRoomGrantEffective,
  isSealedRoomScope,
  isVerifiedRoomGrantOwner,
  normalizeRoomParticipantRef,
  normalizeRoomScope,
  openFileBundle,
  revokeRoomScope,
  roomGrantsDirFor,
  type FriendRecord,
  type FriendStore,
  type IdentityProvider,
  type RoomGrantStore,
  type RoomParticipantRef,
  type ScopedRoomGrant,
} from "../index"

const REPO_ROOT = join(__dirname, "..", "..")
const NOW = "2026-12-09T08:00:00.000Z"
const NOW_DATE = new Date(NOW)
const NOW_MS = NOW_DATE.getTime()
const TENANT = "tenant-contoso"
const PARTNER_TENANT = "tenant-partner"
const ROOM = "group:q1-pilot;+;room-1"

class MemoryFriendStore implements FriendStore {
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

class MemoryRoomGrantStore implements RoomGrantStore {
  readonly records = new Map<string, ScopedRoomGrant>()
  async get(id: string) {
    return this.records.get(id) ?? null
  }
  async put(id: string, grant: ScopedRoomGrant) {
    this.records.set(id, grant)
  }
  async delete(id: string) {
    this.records.delete(id)
  }
  async listAll() {
    return Array.from(this.records.values())
  }
}

function makeFriend(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "owner-ari",
    name: "Ari",
    role: "family",
    trustLevel: "family",
    admissionState: "active",
    kind: "human",
    connections: [],
    externalIds: [
      { provider: "aad" as IdentityProvider, externalId: "entra-ari", tenantId: TENANT, linkedAt: NOW },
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

const ariRoster = {
  provider: "aad",
  externalId: "entra-ari",
  tenantId: TENANT,
  participantType: "internal" as const,
  authenticated: true,
  identitySource: "platform_verified" as const,
}

const samRoster = {
  provider: "aad",
  externalId: "entra-sam",
  tenantId: TENANT,
  participantType: "internal" as const,
  authenticated: true,
  identitySource: "platform_verified" as const,
}

const jordanRef: RoomParticipantRef = {
  provider: "aad",
  externalId: "entra-jordan",
  tenantId: PARTNER_TENANT,
}

const jordanRoster = {
  provider: "aad",
  externalId: "entra-jordan",
  tenantId: PARTNER_TENANT,
  displayName: "Jordan",
  participantType: "external_guest" as const,
  authenticated: true,
  identitySource: "platform_verified" as const,
}

const alexRoster = {
  provider: "aad",
  externalId: "entra-alex",
  tenantId: "tenant-other",
  displayName: "Alex",
  participantType: "external_guest" as const,
  authenticated: true,
  identitySource: "platform_verified" as const,
}

describe("room scope validation and hard structural seals", () => {
  it("distinguishes grantable project scopes from sealed and syntactically invalid scopes", () => {
    expect(isGrantableRoomScope("q1-pilot")).toBe(true)
    expect(normalizeRoomScope("  Q1-Pilot/v2:beta  ")).toBe("q1-pilot/v2:beta")
    expect(isGrantableRoomScope(123)).toBe(false)

    // Hard-sealed scopes can NEVER be granted.
    for (const sealed of [
      "private_1on1",
      "PRIVATE_1ON1",
      "private:notes",
      "private.dm",
      "personal_notes",
      "owner_memory",
      "global",
      "global_internal",
      "all",
      "*",
      "q1-*",
      "tools.internal_write",
      "memory.owner_read",
      "friends_set_trust",
      "set_trust",
      "file_write",
      "admin-panel",
      "system",
      "root",
      "__proto__",
    ]) {
      expect(isSealedRoomScope(sealed), sealed).toBe(true)
      expect(isGrantableRoomScope(sealed), sealed).toBe(false)
      expect(normalizeRoomScope(sealed), sealed).toBeNull()
    }

    // Invalid syntax (empty, spaces, traversal, overly long, leading punctuation).
    for (const bad of ["", "   ", "../escape", "a..b", "q1 pilot", "-bad", "a".repeat(65)]) {
      expect(isSealedRoomScope(bad), bad).toBe(false)
      expect(isGrantableRoomScope(bad), bad).toBe(false)
      expect(normalizeRoomScope(bad), bad).toBeNull()
    }
  })

  it("validates participant refs and verified owner standing fail-closed", () => {
    expect(normalizeRoomParticipantRef({ provider: "aad", externalId: "  u1 ", tenantId: " t1 " })).toEqual({
      provider: "aad",
      externalId: "u1",
      tenantId: "t1",
    })
    expect(normalizeRoomParticipantRef({ provider: "aad", externalId: "u1", tenantId: "   " })).toEqual({
      provider: "aad",
      externalId: "u1",
    })
    expect(normalizeRoomParticipantRef({ provider: "aad", externalId: "   " })).toBeNull()
    expect(normalizeRoomParticipantRef({ provider: "a2a-agent", externalId: "bot" })).toBeNull()
    expect(
      normalizeRoomParticipantRef({ provider: "bogus" as IdentityProvider, externalId: "u1" }),
    ).toBeNull()

    expect(isVerifiedRoomGrantOwner(makeFriend())).toBe(true)
    expect(isVerifiedRoomGrantOwner(makeFriend({ kind: undefined }))).toBe(true)
    expect(isVerifiedRoomGrantOwner(makeFriend({ kind: "agent" }))).toBe(false)
    expect(isVerifiedRoomGrantOwner(makeFriend({ trustLevel: "friend" }))).toBe(false)
    expect(isVerifiedRoomGrantOwner(makeFriend({ admissionState: "unverified" }))).toBe(false)
    expect(isVerifiedRoomGrantOwner(makeFriend({ admissionState: "revoked" }))).toBe(false)
    expect(
      isVerifiedRoomGrantOwner(
        makeFriend({
          trustReset: { at: NOW, reason: "did_changed", previousTrust: "family" },
        }),
      ),
    ).toBe(false)
  })

  it("enforces isRoomGrantEffective fail-closed rules on damaged or expired grants", () => {
    const base: ScopedRoomGrant = {
      id: "g1",
      roomId: ROOM,
      scopes: ["q1-pilot"],
      approvedParticipants: [jordanRef],
      grantedBy: "owner-ari",
      grantedAt: NOW,
    }
    expect(isRoomGrantEffective(base)).toBe(true)
    expect(isRoomGrantEffective(base, NOW_DATE)).toBe(true)
    expect(isRoomGrantEffective({ ...base, revokedAt: NOW }, NOW_MS)).toBe(false)
    expect(isRoomGrantEffective({ ...base, roomId: "  " }, NOW_MS)).toBe(false)
    expect(isRoomGrantEffective({ ...base, grantedBy: "" }, NOW_MS)).toBe(false)
    expect(isRoomGrantEffective({ ...base, scopes: [] }, NOW_MS)).toBe(false)
    expect(isRoomGrantEffective({ ...base, scopes: ["q1-pilot", "private_1on1"] }, NOW_MS)).toBe(false)
    expect(
      isRoomGrantEffective({ ...base, approvedParticipants: [{ provider: "a2a-agent", externalId: "bot" }] }, NOW_MS),
    ).toBe(false)
    expect(isRoomGrantEffective({ ...base, expiresAt: "not-a-date" }, NOW_MS)).toBe(false)
    expect(isRoomGrantEffective({ ...base, expiresAt: NOW }, NOW_MS)).toBe(false)
    expect(isRoomGrantEffective({ ...base, expiresAt: "2026-12-09T09:00:00.000Z" }, NOW_MS)).toBe(true)
  })

  it("keeps buildMeetingCapabilityEnvelope structurally sealed even with active room scopes", () => {
    const sealed = buildMeetingCapabilityEnvelope("stranger", ["Q1-Pilot", "private_1on1", "q1-pilot", "tools.internal_write"])
    expect(sealed.trustCeiling).toBe("stranger")
    expect(sealed.toolTier).toBe("guest_safe")
    expect(sealed.memoryScope).toBe("meeting_public_only")
    expect(sealed.allowPrivateMemory).toBe(false)
    expect(sealed.allowInternalTools).toBe(false)
    expect(sealed.internalContextPermitted).toBe(false)
    expect(sealed.activeRoomScopes).toEqual(["q1-pilot"])
    expect(sealed.allowedCapabilities).toEqual(["meeting.converse", "room_scope.read:q1-pilot"])
    expect(sealed.restrictedCapabilities).toContain("memory.owner_read")
    expect(sealed.restrictedCapabilities).toContain("tools.internal_write")

    // Passing only sealed/invalid scopes leaves the envelope untouched (no activeRoomScopes field).
    const none = buildMeetingCapabilityEnvelope("stranger", ["private_1on1", "*"])
    expect(none.activeRoomScopes).toBeUndefined()
    expect(none.allowedCapabilities).toEqual(["meeting.converse"])
  })
})

describe("scoped room grant lifecycle: fail-closed default, owner grant, 3rd-party drop, TTL, revoke", () => {
  it("enforces every invariant end-to-end with audit logging", async () => {
    const ari = makeFriend()
    const sam = makeFriend({
      id: "friend-sam",
      name: "Sam",
      role: "friend",
      trustLevel: "friend",
      externalIds: [{ provider: "aad", externalId: "entra-sam", tenantId: TENANT, linkedAt: NOW }],
    })
    const store = new MemoryFriendStore([ari, sam])
    const roomGrants = new MemoryRoomGrantStore()
    const audit = new MemoryAuditSink()

    // 1. Default fail-closed when external Jordan joins with zero grants.
    const defaultEval = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [ariRoster, samRoster, jordanRoster],
      homeTenantId: TENANT,
      requestedScopes: ["q1-pilot", "internal-roadmap", "private_1on1"],
      now: NOW_DATE,
    })
    expect(defaultEval.failClosed).toBe(true)
    expect(defaultEval.activeScopes).toEqual([])
    expect(defaultEval.reason).toBe("no_active_grants")
    expect(defaultEval.scopeDecisions["q1-pilot"]).toEqual({ allowed: false, reason: "scope_not_granted" })
    expect(defaultEval.scopeDecisions["private_1on1"]).toEqual({ allowed: false, reason: "scope_sealed" })

    // 2. Non-owner (Sam, friend) CANNOT grant room scopes!
    const deniedSam = await grantRoomScope(
      store,
      roomGrants,
      {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: sam.id,
        participants: [jordanRef],
        now: NOW_DATE,
      },
      { sink: audit, actor: "agent:stdio", originSense: "stdio" },
    )
    expect(deniedSam.ok).toBe(false)
    expect(deniedSam.status).toBe("unauthorized")
    expect(audit.list()).toHaveLength(0)

    // 3. Verified owner Ari grants "q1-pilot" for Jordan with 1-hour TTL.
    const granted = await grantRoomScope(
      store,
      roomGrants,
      {
        roomId: ROOM,
        scopes: ["Q1-Pilot", "q1-pilot"],
        grantedBy: ari.id,
        participants: [jordanRef, jordanRef],
        ttlSeconds: 3600,
        reason: "Jordan under NDA for Q1 pilot",
        now: NOW_DATE,
      },
      { sink: audit, actor: "agent:stdio", originSense: "stdio" },
    )
    expect(granted.ok).toBe(true)
    expect(granted.status).toBe("granted")
    expect(granted.grant?.scopes).toEqual(["q1-pilot"])
    expect(granted.grant?.approvedParticipants).toEqual([jordanRef])
    expect(granted.grant?.expiresAt).toBe("2026-12-09T09:00:00.000Z")
    expect(audit.list()).toHaveLength(1)
    expect(audit.list()[0]).toMatchObject({
      action: "grant_room_scope",
      roomId: ROOM,
      scopes: ["q1-pilot"],
      actor: "agent:stdio",
      originSense: "stdio",
    })

    // "q1-pilot" allowed; "internal-roadmap" & "private_1on1" & mutating tools strictly denied!
    const elevated = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [ariRoster, samRoster, jordanRoster],
      homeTenantId: TENANT,
      requestedScopes: ["q1-pilot", "internal-roadmap", "private_1on1", "friends_set_trust", "bad scope"],
      now: new Date(NOW_MS + 60_000),
    })
    expect(elevated.failClosed).toBe(false)
    expect(elevated.activeScopes).toEqual(["q1-pilot"])
    expect(elevated.reason).toBe("scopes_active")
    expect(elevated.scopeDecisions["q1-pilot"]).toEqual({ allowed: true, reason: "granted" })
    expect(elevated.scopeDecisions["internal-roadmap"]).toEqual({ allowed: false, reason: "scope_not_granted" })
    expect(elevated.scopeDecisions["private_1on1"]).toEqual({ allowed: false, reason: "scope_sealed" })
    expect(elevated.scopeDecisions["friends_set_trust"]).toEqual({ allowed: false, reason: "scope_sealed" })
    expect(elevated.scopeDecisions["bad scope"]).toEqual({ allowed: false, reason: "scope_invalid" })
    expect(elevated.sealedInvariants).toEqual({
      privateMemorySealed: true,
      globalInternalSealed: true,
      mutatingToolsSealed: true,
    })

    // 4. Second unapproved external Alex joins mid-conversation -> immediate fail-closed drop
    //    AND evaluateMeetingTransition forces a realtime voice session KV-cache reset!
    const transitionDrop = await evaluateMeetingTransition(store, {
      previousRoster: [ariRoster, samRoster, jordanRoster],
      currentRoster: [ariRoster, samRoster, jordanRoster, alexRoster],
      homeTenantId: TENANT,
      groupExternalId: ROOM,
      roomGrants,
      now: new Date(NOW_MS + 120_000),
    })
    expect(transitionDrop.ceiling_before).toBe("stranger")
    expect(transitionDrop.ceiling_after).toBe("stranger")
    expect(transitionDrop.active_scopes_before).toEqual(["q1-pilot"])
    expect(transitionDrop.active_scopes_after).toEqual([])
    expect(transitionDrop.scopes_dropped).toBe(true)
    expect(transitionDrop.dropped_scopes).toEqual(["q1-pilot"])
    expect(transitionDrop.requires_voice_session_reset).toBe(true)
    expect(transitionDrop.reset_reasons).toEqual(["room_scope_invalidated"])
    expect(transitionDrop.direction).toBe("downgraded")
    expect(transitionDrop.unapproved_external_participants).toHaveLength(1)
    expect(transitionDrop.unapproved_external_participants![0].externalId).toBe("entra-alex")
    expect(transitionDrop.previous_capability_envelope.activeRoomScopes).toEqual(["q1-pilot"])
    expect(transitionDrop.capability_envelope.activeRoomScopes).toBeUndefined()

    // 5. TTL expiry immediately reverts to fail-closed even when Alex leaves!
    const expiredEval = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [ariRoster, samRoster, jordanRoster],
      homeTenantId: TENANT,
      requestedScopes: ["q1-pilot"],
      includeInactive: true,
      now: new Date(NOW_MS + 3_600_000),
    })
    expect(expiredEval.failClosed).toBe(true)
    expect(expiredEval.activeScopes).toEqual([])
    expect(expiredEval.reason).toBe("no_active_grants")
    expect(expiredEval.grants).toHaveLength(1)
    expect(expiredEval.grants[0].effective).toBe(false)

    // 6. Explicit revoke before expiry seals immediately and preserves audit trail.
    const revoked = await revokeRoomScope(
      store,
      roomGrants,
      { grantId: granted.grant!.id, revokedBy: ari.id, now: new Date(NOW_MS + 180_000) },
      { sink: audit },
    )
    expect(revoked.ok).toBe(true)
    expect(revoked.status).toBe("revoked")
    expect(revoked.revokedCount).toBe(1)
    expect(audit.list()).toHaveLength(2)
    expect(audit.list()[1]).toMatchObject({ action: "revoke_room_scope", actor: "unknown", grantId: granted.grant!.id })

    const afterRevoke = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [ariRoster, samRoster, jordanRoster],
      homeTenantId: TENANT,
      now: new Date(NOW_MS + 200_000),
    })
    expect(afterRevoke.failClosed).toBe(true)
    expect(afterRevoke.activeScopes).toEqual([])

    // Double revoke is an idempotent noop.
    const noop = await revokeRoomScope(store, roomGrants, { grantId: granted.grant!.id })
    expect(noop).toMatchObject({ ok: true, status: "noop", revokedCount: 0 })
  })

  it("handles validation errors, room-wide seal, owner downgrade, internal standing checks, and pure edge cases", async () => {
    const ari = makeFriend()
    const bot = makeFriend({
      id: "f-bot",
      name: "Bot",
      kind: "agent",
      trustLevel: "family",
      externalIds: [{ provider: "aad", externalId: "entra-bot", tenantId: TENANT, linkedAt: NOW }],
    })
    const revokedInternal = makeFriend({
      id: "f-revoked",
      name: "ExEmployee",
      trustLevel: "friend",
      admissionState: "revoked",
      externalIds: [{ provider: "aad", externalId: "entra-ex", tenantId: TENANT, linkedAt: NOW }],
    })
    const store = new MemoryFriendStore([ari, bot, revokedInternal])
    const roomGrants = new MemoryRoomGrantStore()
    const audit = new MemoryAuditSink()

    // Input validation branches on grantRoomScope
    expect((await grantRoomScope(store, roomGrants, { roomId: "  ", scopes: ["q1-pilot"], grantedBy: ari.id })).status).toBe("invalid")
    expect((await grantRoomScope(store, roomGrants, { roomId: ROOM, scopes: ["q1-pilot"], grantedBy: "  " })).status).toBe("invalid")
    expect((await grantRoomScope(store, roomGrants, { roomId: ROOM, scopes: [], grantedBy: ari.id })).status).toBe("invalid")
    expect((await grantRoomScope(store, roomGrants, { roomId: ROOM, scopes: ["private_1on1"], grantedBy: ari.id })).status).toBe("forbidden_scope")
    expect((await grantRoomScope(store, roomGrants, { roomId: ROOM, scopes: ["bad scope"], grantedBy: ari.id })).status).toBe("invalid")
    expect(
      (await grantRoomScope(store, roomGrants, {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: ari.id,
        participants: [{ provider: "a2a-agent", externalId: "peer" }],
      })).status,
    ).toBe("invalid")
    expect(
      (await grantRoomScope(store, roomGrants, {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: ari.id,
        expiresAt: "2099-01-01T00:00:00.000Z",
        ttlSeconds: 60,
      })).status,
    ).toBe("invalid")
    expect(
      (await grantRoomScope(store, roomGrants, {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: ari.id,
        expiresAt: "not-a-date",
      })).status,
    ).toBe("invalid")
    expect(
      (await grantRoomScope(store, roomGrants, {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: ari.id,
        expiresAt: "2020-01-01T00:00:00.000Z",
        now: NOW_DATE,
      })).status,
    ).toBe("invalid")
    expect(
      (await grantRoomScope(store, roomGrants, {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: ari.id,
        ttlSeconds: 0,
      })).status,
    ).toBe("invalid")
    expect(
      (await grantRoomScope(store, roomGrants, {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: ari.id,
        ttlSeconds: MAX_ROOM_GRANT_TTL_SECONDS + 1,
      })).status,
    ).toBe("invalid")

    // Valid grant with explicit ISO expiresAt, participant without tenantId, and audit sink omitting actor/originSense
    const g1 = await grantRoomScope(
      store,
      roomGrants,
      {
        roomId: ROOM,
        scopes: ["q1-pilot"],
        grantedBy: ari.id,
        participants: [{ provider: "aad", externalId: "entra-notenant" }],
        expiresAt: "2027-01-01T00:00:00.000Z",
        now: NOW_DATE,
      },
      { sink: audit },
    )
    expect(g1.ok).toBe(true)

    // Internal-only roster (including an unknown internal user) unlocks room grant;
    // stored agent, revoked internal, or pending trustReset internal fails closed!
    const internalOnly = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [
        ariRoster,
        { provider: "aad", externalId: "entra-unknown-int", tenantId: TENANT, participantType: "internal", authenticated: true },
      ],
      homeTenantId: TENANT,
      now: NOW_DATE,
    })
    expect(internalOnly.failClosed).toBe(false)
    expect(internalOnly.activeScopes).toEqual(["q1-pilot"])

    const resetInternal = makeFriend({
      id: "f-reset-int",
      name: "ResetInternal",
      trustLevel: "friend",
      admissionState: "active",
      trustReset: { at: NOW, reason: "did_changed", previousTrust: "friend" },
      externalIds: [{ provider: "aad", externalId: "entra-reset-int", tenantId: TENANT, linkedAt: NOW }],
    })
    await store.put(resetInternal.id, resetInternal)
    const noRosterEval = await evaluateRoomScopes(store, roomGrants, { roomId: ROOM, now: NOW_DATE })
    expect(noRosterEval.failClosed).toBe(true)
    expect(noRosterEval.reason).toBe("roster_not_provided")
    expect(noRosterEval.grants).toHaveLength(1)

    const withBlankInternal = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [{ provider: "aad", externalId: "   ", participantType: "internal" }],
      homeTenantId: TENANT,
      now: NOW_DATE,
    })
    expect(withBlankInternal.failClosed).toBe(true)
    expect(withBlankInternal.reason).toBe("non_grantable_participant_present")

    const withResetInternal = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [
        ariRoster,
        { provider: "aad", externalId: "entra-reset-int", tenantId: TENANT, participantType: "internal", authenticated: true },
      ],
      homeTenantId: TENANT,
      now: NOW_DATE,
    })
    expect(withResetInternal.failClosed).toBe(true)
    expect(withResetInternal.reason).toBe("non_grantable_participant_present")

    const withStoredBot = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [
        ariRoster,
        { provider: "aad", externalId: "entra-bot", tenantId: TENANT, participantType: "internal", authenticated: true },
      ],
      homeTenantId: TENANT,
      now: NOW_DATE,
    })
    expect(withStoredBot.failClosed).toBe(true)
    expect(withStoredBot.reason).toBe("non_grantable_participant_present")

    const withRevoked = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [
        ariRoster,
        { provider: "aad", externalId: "entra-ex", tenantId: TENANT, participantType: "internal", authenticated: true },
      ],
      homeTenantId: TENANT,
      now: NOW_DATE,
    })
    expect(withRevoked.failClosed).toBe(true)
    expect(withRevoked.reason).toBe("non_grantable_participant_present")

    // Pure edge cases: omitted roster, empty roster, invalid identity, anonymous, agent_peer,
    // no common scope between two approved externals, tenant-less external ref, and cross-room isolation.
    expect(
      evaluateRoomScopesPure({ roomId: ROOM, grants: [g1.grant!], nowMs: NOW_MS }).reason,
    ).toBe("roster_not_provided")
    expect(
      evaluateRoomScopesPure({ roomId: ROOM, grants: [g1.grant!], roster: [], nowMs: NOW_MS }).reason,
    ).toBe("empty_roster")
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [g1.grant!],
        roster: [{ provider: "bogus", externalId: "x" }],
        nowMs: NOW_MS,
      }).reason,
    ).toBe("non_grantable_participant_present")
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [g1.grant!],
        roster: [{ provider: "aad", externalId: "anon-1", participantType: "anonymous" }],
        nowMs: NOW_MS,
      }).reason,
    ).toBe("non_grantable_participant_present")
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [g1.grant!],
        roster: [{ provider: "a2a-agent", externalId: "peer-1", participantType: "internal" }],
        nowMs: NOW_MS,
      }).reason,
    ).toBe("non_grantable_participant_present")
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [],
        roster: [{ provider: "aad", externalId: "no-tenant-guest", participantType: "external_guest" }],
        nowMs: NOW_MS,
      }).unapprovedExternalParticipants[0].tenantId,
    ).toBeUndefined()
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [
          {
            id: "a",
            roomId: ROOM,
            scopes: ["scope-a"],
            approvedParticipants: [{ provider: "aad", externalId: "u1" }],
            grantedBy: ari.id,
            grantedAt: NOW,
          },
          {
            id: "b",
            roomId: ROOM,
            scopes: ["scope-b"],
            approvedParticipants: [{ provider: "aad", externalId: "u2" }],
            grantedBy: ari.id,
            grantedAt: NOW,
          },
        ],
        roster: [
          { provider: "aad", externalId: "u1", participantType: "external_guest" },
          { provider: "aad", externalId: "u2", participantType: "external_guest" },
        ],
        nowMs: NOW_MS,
      }).reason,
    ).toBe("no_common_scope")

    // Grant with no-tenant external not matching tenant-less internal when homeTenantId absent
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [g1.grant!],
        roster: [{ provider: "aad", externalId: "entra-ari", participantType: "internal" }],
        nowMs: NOW_MS,
      }).activeScopes,
    ).toEqual(["q1-pilot"])

    // Unapproved external with no tenantId
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [
          {
            ...g1.grant!,
            approvedParticipants: [{ provider: "aad", externalId: "other-u" }],
          },
        ],
        roster: [{ provider: "aad", externalId: "unapproved-no-tenant", participantType: "external_guest" }],
        nowMs: NOW_MS,
      }).unapprovedExternalParticipants[0].tenantId,
    ).toBeUndefined()

    // Non-matching participantRefEquals with invalid stored ref defensive check
    expect(
      evaluateRoomScopesPure({
        roomId: ROOM,
        grants: [
          {
            ...g1.grant!,
            approvedParticipants: [{ provider: "aad", externalId: "entra-jordan" }],
          },
        ],
        roster: [{ provider: "aad", externalId: "entra-jordan", tenantId: PARTNER_TENANT, participantType: "external_guest" }],
        nowMs: NOW_MS,
      }).failClosed,
    ).toBe(true)

    // Other room grant is ignored; owner downgrade invalidates existing grant immediately!
    await grantRoomScope(store, roomGrants, {
      roomId: "group:other-room",
      scopes: ["other-proj"],
      grantedBy: ari.id,
      now: NOW_DATE,
    })
    await store.put(ari.id, { ...ari, trustLevel: "friend" })
    const afterOwnerDowngrade = await evaluateRoomScopes(store, roomGrants, {
      roomId: ROOM,
      roster: [ariRoster],
      homeTenantId: TENANT,
      now: NOW_DATE,
    })
    expect(afterOwnerDowngrade.failClosed).toBe(true)
    await store.put(ari.id, ari)

    // Revoke validation branches + room-wide revoke (session close)
    expect((await revokeRoomScope(store, roomGrants, {})).status).toBe("invalid")
    expect((await revokeRoomScope(store, roomGrants, { grantId: "g1", roomId: ROOM })).status).toBe("invalid")
    expect((await revokeRoomScope(store, roomGrants, { grantId: "../bad" })).status).toBe("invalid")
    expect((await revokeRoomScope(store, roomGrants, { grantId: "missing" })).status).toBe("not_found")
    expect((await revokeRoomScope(store, roomGrants, { grantId: g1.grant!.id, revokedBy: "   " })).status).toBe("unauthorized")
    expect((await revokeRoomScope(store, roomGrants, { grantId: g1.grant!.id, revokedBy: bot.id })).status).toBe("unauthorized")

    // Revoke by grantId with no sink AND with sink+originSense+no revokedBy
    const gSolo1 = await grantRoomScope(store, roomGrants, { roomId: "group:solo", scopes: ["q1-pilot"], grantedBy: ari.id, now: NOW_DATE })
    const gSolo2 = await grantRoomScope(store, roomGrants, { roomId: "group:solo", scopes: ["q1-pilot"], grantedBy: ari.id, now: NOW_DATE })
    expect((await revokeRoomScope(store, roomGrants, { grantId: gSolo1.grant!.id })).status).toBe("revoked")
    expect(
      (await revokeRoomScope(
        store,
        roomGrants,
        { grantId: gSolo2.grant!.id },
        { sink: audit, actor: "agent:stdio", originSense: "stdio" },
      )).status,
    ).toBe("revoked")

    // Revoke by roomId with revokedBy + sink (omitting actor/originSense), with originSense, and noop on second call
    const g2 = await grantRoomScope(store, roomGrants, {
      roomId: ROOM,
      scopes: ["q1-pilot"],
      grantedBy: ari.id,
      now: NOW_DATE,
    })
    expect(g2.ok).toBe(true)
    const beforeSealAudit = audit.list().length
    const roomSeal = await revokeRoomScope(
      store,
      roomGrants,
      { roomId: ROOM, revokedBy: ari.id, now: NOW_DATE },
      { sink: audit },
    )
    expect(roomSeal).toMatchObject({ ok: true, status: "revoked", revokedCount: 2 })
    expect(audit.list()).toHaveLength(beforeSealAudit + 2)

    const roomSealNoop = await revokeRoomScope(store, roomGrants, { roomId: ROOM, now: NOW_DATE })
    expect(roomSealNoop).toMatchObject({ ok: true, status: "noop", revokedCount: 0 })

    // Revoke by roomId with no sink on an active room, plus with originSense + no revokedBy
    const otherSeal = await revokeRoomScope(store, roomGrants, { roomId: "group:other-room" })
    expect(otherSeal).toMatchObject({ ok: true, status: "revoked", revokedCount: 1 })
    await grantRoomScope(store, roomGrants, { roomId: "group:room-origin", scopes: ["q1-pilot"], grantedBy: ari.id, now: NOW_DATE })
    const originSeal = await revokeRoomScope(
      store,
      roomGrants,
      { roomId: "group:room-origin" },
      { sink: audit, actor: "agent:stdio", originSense: "stdio" },
    )
    expect(originSeal).toMatchObject({ ok: true, status: "revoked", revokedCount: 1 })
  })
})

describe("FileRoomGrantStore and openFileBundle", () => {
  it("persists atomically, enforces safe ids, rejects tampered files on disk, and wires through openFileBundle", async () => {
    const dir = mkdtempSync(join(REPO_ROOT, ".friends-room-grants-test-"))
    try {
      const bundle = openFileBundle(join(dir, "friends"))
      expect(bundle.roomGrantsDir).toBe(roomGrantsDirFor(join(dir, "friends")))
      const rg = bundle.roomGrants

      // Safe id enforcement
      expect(await rg.get("../escape")).toBeNull()
      await expect(
        rg.put("../escape", {
          id: "../escape",
          roomId: ROOM,
          scopes: ["q1-pilot"],
          approvedParticipants: [],
          grantedBy: "owner-ari",
          grantedAt: NOW,
        }),
      ).rejects.toThrow("room grant id is invalid")
      await expect(
        rg.put("bad-scope", {
          id: "bad-scope",
          roomId: ROOM,
          scopes: ["private_1on1"],
          approvedParticipants: [],
          grantedBy: "owner-ari",
          grantedAt: NOW,
        }),
      ).rejects.toThrow("room grant is invalid")
      await expect(rg.delete("../escape")).rejects.toThrow("room grant id is invalid")

      // Roundtrip valid grant with duplicate participants (incl. no-tenant participant), no-expiry grant,
      // expiry, reason, delete + ENOENT delete
      const valid: ScopedRoomGrant = {
        id: "rg-valid",
        roomId: ROOM,
        scopes: ["Q1-Pilot", "q1-pilot"],
        approvedParticipants: [jordanRef, jordanRef, { provider: "aad", externalId: "entra-notenant" }],
        grantedBy: "owner-ari",
        grantedAt: NOW,
        expiresAt: "2027-01-01T00:00:00.000Z",
        reason: "  NDA pilot  ",
      }
      await rg.put("rg-valid", valid)
      const loaded = await rg.get("rg-valid")
      expect(loaded).toEqual({
        id: "rg-valid",
        roomId: ROOM,
        scopes: ["q1-pilot"],
        approvedParticipants: [jordanRef, { provider: "aad", externalId: "entra-notenant" }],
        grantedBy: "owner-ari",
        grantedAt: NOW,
        expiresAt: "2027-01-01T00:00:00.000Z",
        reason: "NDA pilot",
      })
      await rg.put("rg-no-expiry", {
        id: "rg-no-expiry",
        roomId: ROOM,
        scopes: ["q1-pilot"],
        approvedParticipants: [],
        grantedBy: "owner-ari",
        grantedAt: NOW,
      })
      expect((await rg.get("rg-no-expiry"))?.expiresAt).toBeUndefined()

      // Non-string expiresAt / revokedAt / missing grantedAt / omitted approvedParticipants normalization
      writeFileSync(
        join(bundle.roomGrantsDir, "rg-damaged-dates.json"),
        JSON.stringify({
          roomId: ROOM,
          scopes: ["q1-pilot"],
          grantedBy: "owner-ari",
          expiresAt: 12345,
          revokedAt: true,
        }),
      )
      const damagedDates = await rg.get("rg-damaged-dates")
      expect(damagedDates?.expiresAt).toBe("12345")
      expect(damagedDates?.revokedAt).toBe("true")
      expect(isRoomGrantEffective(damagedDates!, NOW_MS)).toBe(false)

      // Corrupt / tampered files on disk read as null (damage reads as less consent)
      const badPayloads: Record<string, string> = {
        "bad-json.json": "{not json",
        "bad-array.json": "[]",
        "bad-missing-room.json": JSON.stringify({ scopes: ["q1-pilot"], grantedBy: "o" }),
        "bad-blank-room.json": JSON.stringify({ roomId: "  ", scopes: ["q1-pilot"], grantedBy: "o" }),
        "bad-empty-scopes.json": JSON.stringify({ roomId: ROOM, scopes: [], grantedBy: "o" }),
        "bad-scope-type.json": JSON.stringify({ roomId: ROOM, scopes: [42], grantedBy: "o" }),
        "bad-sealed.json": JSON.stringify({ roomId: ROOM, scopes: ["private_1on1"], grantedBy: "o" }),
        "bad-participants-type.json": JSON.stringify({ roomId: ROOM, scopes: ["q1-pilot"], grantedBy: "o", approvedParticipants: "nope" }),
        "bad-participant-item.json": JSON.stringify({ roomId: ROOM, scopes: ["q1-pilot"], grantedBy: "o", approvedParticipants: [null] }),
        "bad-participant-provider.json": JSON.stringify({ roomId: ROOM, scopes: ["q1-pilot"], grantedBy: "o", approvedParticipants: [{ provider: "bogus", externalId: "x" }] }),
        "bad-participant-tenant.json": JSON.stringify({ roomId: ROOM, scopes: ["q1-pilot"], grantedBy: "o", approvedParticipants: [{ provider: "aad", externalId: "x", tenantId: 9 }] }),
        "bad-participant-agent.json": JSON.stringify({ roomId: ROOM, scopes: ["q1-pilot"], grantedBy: "o", approvedParticipants: [{ provider: "a2a-agent", externalId: "bot" }] }),
        "notes.txt": "ignored non-json",
        ".hidden.json": "{}",
      }
      for (const [name, body] of Object.entries(badPayloads)) {
        writeFileSync(join(bundle.roomGrantsDir, name), body)
      }

      const listed = await rg.listAll()
      expect(listed.map((g) => g.id)).toEqual(["rg-damaged-dates", "rg-no-expiry", "rg-valid"])

      // Delete existing, delete absent (ENOENT), and non-ENOENT error propagation
      await rg.delete("rg-valid")
      expect(await rg.get("rg-valid")).toBeNull()
      await rg.delete("rg-valid")

      // Non-ENOENT unlink error (directory at target file path) propagates cleanly
      mkdirSync(join(bundle.roomGrantsDir, "dir-collision.json"))
      await expect(rg.delete("dir-collision")).rejects.toThrow()

      // Store directly instantiated on new directory
      const standalone = new FileRoomGrantStore(join(dir, "standalone"))
      expect(await standalone.listAll()).toEqual([])
      const directFriends = new FileFriendStore(join(dir, "friends"))
      expect(await directFriends.listAll()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
