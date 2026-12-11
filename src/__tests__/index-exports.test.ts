// Public-API barrel guard (p11 inc2 surface). Asserts the new connect_to + result-return
// symbols are reachable from the package root export, so a future refactor can't silently
// drop them. Mirrors a2a-client-index.test.ts's export-completeness style.
import { describe, it, expect } from "vitest"

import * as friends from "../index"
import type {
  // connect_to surface
  ConnectPeer,
  ConnectAgentsInput,
  ConnectAgentsDeps,
  ConnectResult,
  ConnectStatus,
  AuthorizeConnectInput,
  ConnectAuthorization,
  // gap-1 task-spec
  MissionTaskSpec,
  // gap-2 result-return
  MissionResult,
  MissionResultEnvelope,
  PrepareMissionResultInput,
  PrepareMissionResultResult,
  PrepareMissionResultStatus,
  ImportMissionResultInput,
  ImportMissionResultOptions,
  ImportMissionResultResult,
  ImportMissionResultStatus,
  NoteSourceReference,
  // live meeting & voice readiness surface
  ResolveSpeakerInput,
  ResolveSpeakerResult,
  EvaluateMeetingTransitionInput,
  EvaluateMeetingTransitionResult,
  MeetingCapabilityEnvelope,
  // scoped room grants surface
  RoomGrantStore,
  RoomParticipantRef,
  ScopedRoomGrant,
  RoomScopeEvaluation,
  GrantRoomScopeInput,
  RevokeRoomScopeInput,
  EvaluateRoomScopesInput,
} from "../index"

describe("public API barrel — p11 inc2 surface", () => {
  it("exports the connect_to library fn + the authority predicate", () => {
    expect(typeof friends.connectAgents).toBe("function")
    expect(typeof friends.authorizeConnect).toBe("function")
  })

  it("exports the result-return producer + consumer", () => {
    expect(typeof friends.prepareMissionResult).toBe("function")
    expect(typeof friends.importMissionResult).toBe("function")
  })

  it("exports the live meeting & voice readiness primitives", () => {
    expect(typeof friends.resolveSpeaker).toBe("function")
    expect(typeof friends.evaluateMeetingTransition).toBe("function")
    expect(typeof friends.buildMeetingCapabilityEnvelope).toBe("function")
    expect(typeof friends.isMeetingParticipantType).toBe("function")
    expect(typeof friends.isSpeakerIdentitySource).toBe("function")
  })

  it("exports the scoped room grants primitives and file store", () => {
    expect(typeof friends.FileRoomGrantStore).toBe("function")
    expect(typeof friends.roomGrantsDirFor).toBe("function")
    expect(typeof friends.isSealedRoomScope).toBe("function")
    expect(typeof friends.normalizeRoomScope).toBe("function")
    expect(typeof friends.isGrantableRoomScope).toBe("function")
    expect(typeof friends.isVerifiedRoomGrantOwner).toBe("function")
    expect(typeof friends.isRoomGrantEffective).toBe("function")
    expect(typeof friends.evaluateRoomScopesPure).toBe("function")
    expect(typeof friends.grantRoomScope).toBe("function")
    expect(typeof friends.revokeRoomScope).toBe("function")
    expect(typeof friends.evaluateRoomScopes).toBe("function")
  })

  it("the new types are reachable from the barrel (compile-time)", () => {
    // A representative value typed against each new exported type — fails to compile if
    // the type is not exported from the barrel.
    const peer: ConnectPeer = { agentId: "a" }
    const connectIn: ConnectAgentsInput = { peer, senseType: "local" }
    const connectDeps: ConnectAgentsDeps = { actor: "owner:stdio", originSense: "stdio" }
    const connectRes: ConnectResult = { ok: false, status: "needs_handle_or_introduction" }
    const connectStatus: ConnectStatus = "connected"
    const authIn: AuthorizeConnectInput = { senseType: "local" }
    const auth: ConnectAuthorization = { decision: "commit" }
    const task: MissionTaskSpec = { requestId: "r", summary: "s" }
    const result: MissionResult = { requestId: "r", summary: "s" }
    const env: MissionResultEnvelope = { subject: { missionKey: "k", title: "t" }, fromAgentId: "b", requestId: "r", result, issuedAt: "now" }
    const prepIn: PrepareMissionResultInput = { missionId: "m", toAgentId: "a", requestId: "r", result: { summary: "s" }, selfAgentId: "b" }
    const prepRes: PrepareMissionResultResult = { ok: true, envelope: env }
    const prepStatus: PrepareMissionResultStatus = "no_consent"
    const impIn: ImportMissionResultInput = { envelope: env, fromAgentId: "b", trustOfSource: "family" }
    const impOpts: ImportMissionResultOptions = {}
    const impRes: ImportMissionResultResult = { ok: false, status: "no_delegation" }
    const impStatus: ImportMissionResultStatus = "imported"
    const source: NoteSourceReference = {
      channel: "teams",
      sourceId: "activity-123",
      observedAt: "2026-09-23T05:00:00.000Z",
      assertingFriendId: "friend-alex",
    }
    const speakerIn: ResolveSpeakerInput = { provider: "aad", externalId: "entra-1" }
    const envelope: MeetingCapabilityEnvelope = friends.buildMeetingCapabilityEnvelope("stranger")
    const speakerRes: ResolveSpeakerResult = {
      resolved: false,
      authenticated: false,
      fallbackToStranger: true,
      reason: "unknown_speaker",
      speakerTrustLevel: "stranger",
      effectiveTrustLevel: "stranger",
      displayName: "Unknown",
      kind: "unknown",
      knownVia: "unknown",
      capabilityEnvelope: envelope,
      style: { summary: "neutral", preferences: {}, notes: {} },
    }
    const transIn: EvaluateMeetingTransitionInput = { previousRoster: [], currentRoster: [] }
    const transRes: EvaluateMeetingTransitionResult = {
      channel: "voice",
      ceiling_before: "stranger",
      ceiling_after: "stranger",
      ceiling_dropped: false,
      requires_voice_session_reset: false,
      reset_reasons: [],
      direction: "unchanged",
      roster_verified: true,
      re_elevation_confirmed: false,
      re_elevation_blocked: false,
      joined: [],
      left: [],
      previous_participants: [],
      current_participants: [],
      capability_envelope: envelope,
      previous_capability_envelope: envelope,
    }
    const roomRef: RoomParticipantRef = { provider: "aad", externalId: "entra-jordan" }
    const roomGrant: ScopedRoomGrant = {
      id: "rg-1",
      roomId: "group:pilot",
      scopes: ["q1-pilot"],
      approvedParticipants: [roomRef],
      grantedBy: "owner-1",
      grantedAt: "now",
    }
    const grantIn: GrantRoomScopeInput = { roomId: "group:pilot", scopes: ["q1-pilot"], grantedBy: "owner-1" }
    const revokeIn: RevokeRoomScopeInput = { grantId: "rg-1" }
    const evalIn: EvaluateRoomScopesInput = { roomId: "group:pilot" }
    const evalOut: RoomScopeEvaluation = friends.evaluateRoomScopesPure({ roomId: "group:pilot", grants: [roomGrant], nowMs: 0 })
    const roomStoreCheck: RoomGrantStore | null = null
    expect([peer, connectIn, connectDeps, connectRes, connectStatus, authIn, auth, task, result, env, prepIn, prepRes, prepStatus, impIn, impOpts, impRes, impStatus, source, speakerIn, speakerRes, transIn, transRes, roomRef, roomGrant, grantIn, revokeIn, evalIn, evalOut, roomStoreCheck].length).toBe(29)
  })
})
