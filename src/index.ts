// @ouro.bot/friends — public API barrel.
//
// The who's-who / identity / relationship substrate for agents: a trust ladder
// (family / friend / acquaintance / stranger), multi-party (group) and
// multi-agent (a2a peer) aware, consumed through the FriendStore interface +
// FriendResolver.

// -- Types --
export type {
  FriendRecord,
  DelegationGrant,
  FriendConnection,
  ExternalId,
  IdentityProvider,
  Integration,
  Channel,
  TrustLevel,
  AdmissionState,
  InitiativePolicy,
  RelationshipPolicyProvenance,
  RelationshipPolicyPrimitive,
  RelationshipPolicyPreference,
  RelationshipPolicy,
  AgentMeta,
  AgentAttribution,
  RelationshipOutcome,
  NoteSourceReference,
  NoteProvenance,
  ImportedNote,
  ShareScope,
  ShareGrant,
  MissionKey,
  MissionLearning,
  ImportedLearning,
  MissionRecord,
  CoordinationIntent,
  CoordinationLogEntry,
  MissionCoordination,
  ChannelCapabilities,
  ResolvedContext,
  SenseType,
} from "./types"

export type { Facing } from "./channel"
export type { TrustExplanation, TrustBasis } from "./trust-explanation"
export type {
  Standing,
  StandingTier,
  StandingTally,
  StandingExplanation,
  StandingRule,
  StandingRuleInput,
} from "./standing"
export type {
  FriendStore,
  ExternalIdClaimStore,
  ExternalIdClaimInput,
  ExternalIdCreateCandidate,
  ExternalIdClaimTarget,
  ExternalIdClaimResult,
} from "./store"
export { StaleRecordError } from "./store"
export type { PutOptions } from "./store"
export { retryOnStale } from "./record-update"
export type { GrantStore } from "./grant-store"
export type { MissionStore } from "./mission-store"
export type { FriendResolverParams } from "./resolver"
export type {
  GroupContextParticipant,
  GroupContextUpsertResult,
} from "./group-context"
export type { UsageData } from "./tokens"
export type { FriendOpResult, FriendOpStatus } from "./results"
export type { ApplyFriendNoteInput } from "./notes"
export type { RoomView, RoomMember, RoomKnownVia } from "./room"
export type {
  ConsentPolicy,
  ConsentRecipient,
  ConsentDecisionInput,
} from "./consent"
export type { AgentVerifier } from "./verifier"
export type {
  ProfileShareEnvelope,
  SharedNote,
  PrepareProfileShareInput,
  PrepareProfileShareResult,
  PrepareProfileShareStatus,
  ImportProfileShareInput,
  ImportProfileShareOptions,
  ImportProfileShareResult,
  ImportProfileShareStatus,
} from "./share"
export type {
  GrantShareInput,
  RevokeShareResult,
  ListSharesFilter,
  ListedShare,
} from "./grants"

// -- Values --
export {
  TRUSTED_LEVELS,
  IDENTITY_SCOPES,
  isTrustedLevel,
  isIdentityProvider,
  isIntegration,
  isShareScope,
  isCoordinationIntent,
} from "./types"

export { FileFriendStore } from "./store-file"
export { FileGrantStore, grantsDirFor } from "./grant-store-file"
export { FileRoomGrantStore, roomGrantsDirFor } from "./room-grant-store-file"
export { FileMissionStore, missionsDirFor } from "./mission-store-file"
export type { RoomGrantStore } from "./room-grant-store"
export { openFileBundle } from "./file-bundle"
export type { FileBundle } from "./file-bundle"

export {
  FriendResolver,
  machineOwnerUsername,
  isLocalMachineOwnerIdentity,
  _setMachineOwnerUsernameForTest,
} from "./resolver"

export {
  getChannelCapabilities,
  isKnownChannel,
  knownChannels,
  channelToFacing,
  isRemoteChannel,
  getAlwaysOnSenseNames,
} from "./channel"

export { describeTrustContext } from "./trust-explanation"

// -- Earned standing (brick four): advisory, first-party, derived; never writes trust --
export { assessStanding, explainStanding, DEFAULT_STANDING_RULE } from "./standing"

export { upsertGroupContextParticipants } from "./group-context"

export { accumulateFriendTokens } from "./tokens"

export { applyFriendNote } from "./notes"
export {
  setRelationshipPreference,
  removeRelationshipPreference,
  isRelationshipPolicyProvenance,
  isRelationshipPolicyPrimitive,
} from "./relationship-policy"
export type {
  SetRelationshipPreferenceInput,
  RemoveRelationshipPreferenceInput,
} from "./relationship-policy"
export { prepareMessage, receiveMessage, isApprovalAnswer, MAX_MESSAGE_TEXT_CHARS, MAX_CONVERSATION_ID_CHARS } from "./message"
export type { ApprovalAnswer, ApprovalDecision, MessageEnvelope, ReceivedMessage, PrepareMessageInput, PrepareMessageResult, ReceiveMessageInput, ReceiveMessageOptions, ReceiveMessageResult } from "./message"

export { checkPinnedDelegationGrant } from "./delegation-grant"
export type { PinnedDelegationGrant, PinnedDelegationGrantCheck } from "./delegation-grant"

export { setFriendTrust } from "./trust-mutation"
export type { SetFriendTrustContext } from "./trust-mutation"

export { setFriendAccess, isAdmissionState, isInitiativePolicy } from "./access-mutation"
export type { SetFriendAccessInput, SetFriendAccessContext } from "./access-mutation"

// -- Control-plane audit (Bug B): append-only record of trust mutations --
export { MemoryAuditSink, FileAuditSink, auditPathFor } from "./audit"
export type { AuditSink, ControlPlaneAuditRecord } from "./audit"

export { linkExternalId, unlinkExternalId } from "./link-identity"

export { upsertAgentPeer } from "./agent-peer"

// -- connect_to (brick 8, p11 inc2): the owner links one of their OWN agents into the
// fleet, gated to a management sense (local/closed) — `local` commits; an `open` sense
// downgrades to a confirm-prompt; `closed` is gated by a roster/membership check (never a
// blanket allow); a bare name with no resolvable handle/DID returns needs_handle (never
// fabricated). Writes one `action:"connect"` control-plane audit. `authorizeConnect` is the
// pure authority predicate (consumes a pre-computed AccountMembershipResult — core-clean).
export { connectAgents } from "./connect"
export type { ConnectPeer, ConnectAgentsInput, ConnectAgentsDeps, ConnectResult, ConnectStatus } from "./connect"
export { authorizeConnect } from "./connect-authority"
export type { AuthorizeConnectInput, ConnectAuthorization } from "./connect-authority"

// -- Agent identity (p11 Item 2 — DID re-key): durable home + migrate-on-read --
export { resolveAgentIdentity, withMigratedIdentity } from "./identity"
export type { ResolvedAgentIdentity } from "./identity"

// did-aware friend lookup (the durable cross-agent primary key is the DID).
export { findFriendByDid } from "./friend-lookup"

// -- Account roster (p11 Item 3): pinned roster + TOFU roster-key storage seam --
export { FileRosterStore, rostersDirFor } from "./roster-store-file"
export type { RosterStore, AccountRoster, RosterPin } from "./roster-store"

// -- RosterVerifier seam (Q1): core declares the interface + identity-only default;
// the a2a-client provides the Ed25519 impl (host-injected). Core stays crypto-free.
export { identityRosterVerifier, DEFAULT_ROSTER_VERIFIER } from "./roster-verifier"
export type { RosterVerifier } from "./roster-verifier"

export { MemoryRosterStore } from "./roster-store-memory"

// -- Account-roster membership (Item 3 payoff): family via same_account for a
// key-verified, TOFU-pinned roster member; changed roster key hard-fails. --
export { evaluateAccountMembership, verifiedCandidate, _resetRosterVerifierWarningForTest } from "./account-roster"
export type {
  AccountMembershipDecision,
  AccountMembershipResult,
  EvaluateAccountMembershipInput,
  VerifiedCandidate,
} from "./account-roster"

export { recordRelationshipOutcome } from "./outcomes"

export { recordMission } from "./missions"
export type { RecordMissionInput } from "./missions"

export { whoami } from "./whoami"
export type { WhoamiResult } from "./whoami"

export { resolveRoom } from "./room"

// -- Live voice & Teams meeting readiness (pure, fail-closed) --
export {
  resolveSpeaker,
  evaluateMeetingTransition,
  buildMeetingCapabilityEnvelope,
  isMeetingParticipantType,
  isSpeakerIdentitySource,
} from "./meeting"
export type {
  SpeakerIdentitySource,
  MeetingParticipantType,
  SpeakerResolutionReason,
  MeetingToolTier,
  MeetingMemoryScope,
  MeetingCapabilityEnvelope,
  SpeakerStyleSummary,
  ResolveSpeakerInput,
  ResolveSpeakerResult,
  MeetingRosterParticipant,
  EvaluateMeetingTransitionInput,
  EvaluatedMeetingParticipant,
  MeetingTransitionDirection,
  VoiceSessionResetReason,
  EvaluateMeetingTransitionResult,
} from "./meeting"

// -- OpenClaw Multiplayer role projection (pure, fail-closed) --
export {
  OPENCLAW_ROLE_DEFINITIONS,
  projectTrustLevelToOpenClawRole,
  projectFriendToOpenClawRole,
  buildOpenClawGatewayRolesConfig,
} from "./openclaw/role-projection"
export type {
  OpenClawRoleName,
  OpenClawInvitedPermission,
  OpenClawRoleSessionsPolicy,
  OpenClawRoleDefinition,
  OpenClawRoleProjectionReason,
  ProjectOpenClawRoleInput,
  ProjectedOpenClawRole,
  OpenClawGatewayRolesConfig,
  BuildOpenClawGatewayRolesOptions,
} from "./openclaw/role-projection"

// -- Cross-agent moat (N12): consent · share · import --
// The consent posture is a one-line swap: DEFAULT_CONSENT_POLICY in consent.ts
// (the SWAP POINT). strictPolicy / trustImpliedPolicy / tieredPolicy are the
// three selectable postures; tieredPolicy is the default.
export {
  strictPolicy,
  trustImpliedPolicy,
  tieredPolicy,
  DEFAULT_CONSENT_POLICY,
} from "./consent"

export { tofuVerifier, DEFAULT_AGENT_VERIFIER } from "./verifier"

export { prepareProfileShare, importProfileShare } from "./share"

export { prepareMissionShare, importMissionShare } from "./mission-share"
export type {
  MissionShareEnvelope,
  SharedLearning,
  PrepareMissionShareInput,
  PrepareMissionShareResult,
  PrepareMissionShareStatus,
  ImportMissionShareInput,
  ImportMissionShareOptions,
  ImportMissionShareResult,
  ImportMissionShareStatus,
} from "./mission-share"

// -- Coordination / delegation (brick five): negotiate WHO does a mission --
// Five verbs (request/offer/accept/decline/handoff) over kind:"coordination";
// the ONLY persisted effect is the mission's `coordination` sub-object (assignee +
// an append-only log). Trust-gated + consent-gated (the "coordinate" scope),
// first-party-inviolable, non-transitive (a handoff never forces an assignee).
export {
  prepareCoordination,
  importCoordination,
  DEFAULT_COORDINATION_MAX_FUTURE_SKEW_MS,
  isBoundedCoordinationIssuedAt,
  isValidProposedAssignee,
} from "./coordination"
export type {
  CoordinationEnvelope,
  PrepareCoordinationInput,
  PrepareCoordinationResult,
  PrepareCoordinationStatus,
  ImportCoordinationInput,
  ImportCoordinationOptions,
  ImportCoordinationResult,
  ImportCoordinationStatus,
} from "./coordination"

// -- Result-return / delegation deliverable (gap-2, p11 inc2): B returns its result --
// prepareMissionResult (producer) / importMissionResult (consumer) carry B's actual
// produced deliverable back to A — attributed to B, correlated to A's delegation via
// missionKey + requestId, consent-gated via the existing "coordinate" scope, lands
// quarantined + attributed on import, trust-capped, non-transitive, first-party-inviolable.
// `MissionTaskSpec` (gap-1) rides the CoordinationEnvelope; the new MissionRecord fields
// (delegations / importedDelegations / results / importedResults) are additive.
export {
  prepareMissionResult,
  importMissionResult,
  isValidMissionRequestId,
  isValidMissionResultInput,
} from "./mission-result"
export type {
  PrepareMissionResultInput,
  PrepareMissionResultResult,
  PrepareMissionResultStatus,
  ImportMissionResultInput,
  ImportMissionResultOptions,
  ImportMissionResultResult,
  ImportMissionResultStatus,
} from "./mission-result"
export type { MissionTaskSpec, MissionResult, MissionResultEnvelope } from "./types"

export { grantShare, revokeShare, listShares, isGrantEffective } from "./grants"

// -- Scoped room grants (fail-closed external default + live owner-authorized project scopes) --
export {
  MAX_ROOM_GRANT_TTL_SECONDS,
  MAX_ROOM_SCOPE_LEN,
  isSealedRoomScope,
  normalizeRoomScope,
  isGrantableRoomScope,
  normalizeRoomParticipantRef,
  isVerifiedRoomGrantOwner,
  isRoomGrantEffective,
  evaluateRoomScopesPure,
  grantRoomScope,
  revokeRoomScope,
  evaluateRoomScopes,
} from "./room-grants"
export type {
  RoomParticipantRef,
  ScopedRoomGrant,
  ListedRoomGrant,
  RoomRosterEntry,
  UnapprovedRoomParticipant,
  RoomScopeSealedInvariants,
  RoomScopeEvaluationReason,
  ScopeDecisionReason,
  ScopeDecision,
  EvaluateRoomScopesPureInput,
  RoomScopeEvaluation,
  EvaluateRoomScopesResult,
  GrantRoomScopeInput,
  RoomGrantControlContext,
  GrantRoomScopeResult,
  RevokeRoomScopeInput,
  RevokeRoomScopeResult,
  EvaluateRoomScopesInput,
} from "./room-grants"

// -- Observability seam --
// The package emits structured events through a no-op `emitNervesEvent` by
// default. Pass a real emitter via `setNervesEmitter` to forward them (the
// harness wires its nerves emitter here).
export {
  emitNervesEvent,
  setNervesEmitter,
} from "./observability"
export type { NervesEvent, NervesEmitter, LogLevel } from "./observability"
