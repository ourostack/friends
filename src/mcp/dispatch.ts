// Tool dispatch for the friends MCP server.
//
// MCP sends string-ish args; the coercion helpers normalize them before calling
// the library fns. `dispatchTool` is a flat tool → library-fn map (D9/D10) with
// NO domain logic of its own — every behavior lives in the friends library.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import type { GrantStore } from "../grant-store"
import type { TrustSourceInput } from "../trust-source"
import type { MissionStore } from "../mission-store"
import type { AuditSink, ControlPlaneAuditRecord } from "../audit"
import { resolveAgentIdentity } from "../identity"
import type {
  IdentityProvider,
  TrustLevel,
  AdmissionState,
  InitiativePolicy,
  NoteProvenance,
  AgentMeta,
  ShareScope,
  AgentAttribution,
} from "../types"
import { isIdentityProvider, isShareScope } from "../types"
import { FriendResolver } from "../resolver"
import { authenticateImport } from "./import-auth"
import { describeTrustContext } from "../trust-explanation"
import { assessStanding, explainStanding } from "../standing"
import { getChannelCapabilities, isKnownChannel, knownChannels } from "../channel"
import { upsertGroupContextParticipants } from "../group-context"
import type { GroupContextParticipant } from "../group-context"
import { accumulateFriendTokens } from "../tokens"
import type { UsageData } from "../tokens"
import { applyFriendNote } from "../notes"
import { setFriendTrust } from "../trust-mutation"
import { setFriendAccess } from "../access-mutation"
import { linkExternalId, unlinkExternalId } from "../link-identity"
import { upsertAgentPeer } from "../agent-peer"
import { recordRelationshipOutcome } from "../outcomes"
import { whoami } from "../whoami"
import { observe, perceive, askImpressions, correctImpression, forget, keepUp, reflect, replaceRoster, resolveParty } from "../living"
import { secretOf } from "../living/kinds"
import type { LivingStore, ObserveEvent, RoomKind, Subject, Think, ThinkDepth } from "../living"
import { prepareProfileShare, importProfileShare } from "../share"
import type { ProfileShareEnvelope } from "../share"
import { grantShare, isIsoDate, revokeShare, listShares } from "../grants"
import { recordMission } from "../missions"
import type { RecordMissionInput } from "../missions"
import { prepareMissionShare, importMissionShare } from "../mission-share"
import type { MissionShareEnvelope } from "../mission-share"
import { prepareCoordination, importCoordination, isBoundedCoordinationIssuedAt, isValidProposedAssignee } from "../coordination"
import type { CoordinationEnvelope } from "../coordination"
import { isCoordinationIntent } from "../types"
import { connectAgents } from "../connect"
import type { SenseType } from "../types"
import type { AccountMembershipResult } from "../account-roster"
import { prepareMissionResult, importMissionResult, isValidMissionRequestId, isValidMissionResultInput } from "../mission-result"
import type { MissionResultEnvelope } from "../types"

type Args = Record<string, unknown>

/** The rooms-and-impressions store the living tools use. */
export interface LivingContext {
  store: LivingStore
  /** The harness's model lane for reflect (or the MCP client's sampling). Without it, reflect hands the brief back. */
  think?: Think
}

/** A person (`person`, a friend id) or a room (`room`, its id): the subject of an impression door. */
async function subjectArg(store: FriendStore, args: Args): Promise<Subject | DispatchResult> {
  const person = coerceOptionalString(args.person)?.trim()
  const room = coerceOptionalString(args.room)?.trim()
  if (person && !room) return { person: await resolveParty(store, person) }
  if (room && !person) return { room }
  return { result: { ok: false, status: "invalid", message: "name exactly one subject: person (a friend id) or room (a room id)" }, isError: true }
}

function isDispatchResult(value: Subject | DispatchResult): value is DispatchResult {
  return "isError" in value
}

/** A library result: `ok:false` is the tool's error. */
function outcome(result: { ok: boolean }): DispatchResult {
  return { result, isError: !result.ok }
}

const NO_LIVING: DispatchResult = {
  result: { ok: false, status: "unsupported", message: "this server has no rooms-and-impressions store; start friends-mcp with --dir, or pass living to createFriendsMcpServer" },
  isError: true,
}

export interface DispatchResult {
  result: unknown
  isError: boolean
}

/** WHO/WHENCE context stamped onto a control-plane audit record (finding 3). The MCP
 * server passes the local owner/sense it was constructed with. */
export interface ControlPlaneContext {
  actor?: string
  originSense?: string
  /** The management SENSE the gate evaluates for `connect_to` (p11 inc2, brick 8).
   * The stdio path is owner-only, so this defaults to `local` (`?? "local"`) — a
   * `local` management sense COMMITS. A network/multi-tenant transport that constructs
   * the server MUST pass its real senseType (`open` ⇒ confirm-prompt downgrade; `closed`
   * ⇒ gated by `membership`). Distinct from `originSense` (a free-form audit string like
   * "stdio"); this is the typed SenseType the authority predicate consumes. */
  senseType?: SenseType
  /** The PRE-COMPUTED account-roster membership for a `closed`-sense `connect_to`
   * (p11 inc2). The stdio `local` path never consults it (left `undefined`); a `closed`
   * network transport supplies the membership it already evaluated against the roster.
   * The boundary stays thin — it forwards this to the library, computing no membership
   * itself (the MCP `resolve_party` path does not wire a roster context). */
  membership?: AccountMembershipResult
  /** Optional canonical agent id (e.g. this agent's `did:key:...`) stamped as `fromAgentId`
   * on outbound envelopes produced by `share_profile`, `share_mission`, `coordinate`, and
   * `send_result`. Takes precedence over `whoami(store)` when set. */
  selfAgentId?: string
}

/** SECURITY (finding 3-A): the friends MCP server speaks JSON-RPC over **stdio**, and
 * stdio is an owner-only channel — the local user who launched the process is the only
 * actor. So when no explicit controlContext is wired, audited mutations are attributed
 * to the stdio owner boundary rather than the generic "unknown". A network/multi-tenant
 * transport MUST pass its own authenticated actor instead of relying on these. */
const STDIO_AGENT_ACTOR = "agent:stdio"
const STDIO_ORIGIN_SENSE = "stdio"

/** Whether wiring an AuditSink should also stamp a record for an `onboard_agent` trust
 * seat: only when the owner explicitly set a trustLevel (a deliberate trust decision).
 * A cold contact with no trustLevel lands at the safe `stranger` default (Bug A) and is
 * NOT an owner trust mutation, so it is not audited. */

export function coerceBool(v: unknown): boolean {
  return v === true || v === "true"
}

export function coerceInt(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  const n = typeof v === "number" ? v : parseInt(String(v), 10)
  return Number.isNaN(n) ? undefined : n
}

export function coerceString(v: unknown): string {
  return typeof v === "string" ? v : ""
}

export function coerceOptionalString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}

// A malformed selector must reach validation: absence can mean forget everything.
const selector = (value: unknown) => value === undefined ? undefined : coerceString(value)

/** The source of a level the owner gave in words; undefined when the call carries none. */
function ownerSaid(args: Args, by: string): TrustSourceInput | undefined {
  const words = coerceString(args.ownerSaid).trim()
  return words ? { how: "owner", by, words } : undefined
}

/** Parse a value that may be a JSON-string-encoded object/array. Returns
 * undefined when the value is absent or the string fails to parse (guarded). */
function parseMaybeJson<T>(v: unknown): T | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T
    } catch {
      return undefined
    }
  }
  return v as T
}

/** Whether an envelope's subject has the shape the import reads: an object whose externalIds is a list of
 * { provider, externalId } strings. Anything else answers invalid rather than throwing mid-import (#222). */
function isProfileShareSubject(subject: unknown): boolean {
  if (!subject || typeof subject !== "object") return false
  const externalIds = (subject as { externalIds?: unknown }).externalIds
  return Array.isArray(externalIds) && externalIds.every((ext) =>
    !!ext && typeof ext === "object" &&
    typeof (ext as { provider?: unknown }).provider === "string" &&
    typeof (ext as { externalId?: unknown }).externalId === "string")
}

/** Whether an envelope's notes, when present, are a list of { key, value } strings, and its outcomes, when present, a
 * list (an outcome that isn't well formed is skipped on import). */
function isSharedPayload(envelope: { notes?: unknown; outcomes?: unknown }): boolean {
  const notesOk = envelope.notes === undefined || (Array.isArray(envelope.notes) && envelope.notes.every((note) =>
    !!note && typeof note === "object" &&
    typeof (note as { key?: unknown }).key === "string" && (note as { key: string }).key !== "__proto__" &&
    typeof (note as { value?: unknown }).value === "string"))
  return notesOk && (envelope.outcomes === undefined || Array.isArray(envelope.outcomes))
}

const IDENTITY_PROVIDER_LIST = "aad, local, teams-conversation, imessage-handle, email-address, a2a-agent, telegram-user or github"

const MISSION_STATUSES: ReadonlySet<string> = new Set(["active", "succeeded", "partial", "failed", "abandoned"])
const INVALID_LIST = Symbol("invalid list")

function parseNonNegativeInt(v: unknown): number | undefined | "invalid" {
  if (v === undefined) return undefined
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? v : "invalid"
  if (typeof v === "string") {
    const trimmed = v.trim()
    if (!/^\d+$/.test(trimmed)) return "invalid"
    const n = Number(trimmed)
    return Number.isSafeInteger(n) ? n : "invalid"
  }
  return "invalid"
}

/** A list argument, given as a list or as its JSON text: undefined when absent, INVALID_LIST when it isn't a list of
 * items that pass `ok`. */
function listArg(v: unknown, ok: (item: unknown) => boolean): unknown[] | undefined | typeof INVALID_LIST {
  if (v === undefined || v === null) return undefined
  let list = v
  if (typeof v === "string") {
    try {
      list = JSON.parse(v)
    } catch {
      return INVALID_LIST
    }
  }
  return Array.isArray(list) && list.every(ok) ? list : INVALID_LIST
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const isGroupParticipant = (v: unknown): v is GroupContextParticipant =>
  isRecord(v) &&
  isIdentityProvider(v.provider) &&
  typeof v.externalId === "string" &&
  v.externalId.trim() !== "" &&
  (v.displayName === undefined || typeof v.displayName === "string") &&
  (v.kind === undefined || v.kind === "human" || v.kind === "agent")
const isParticipant = (v: unknown): boolean =>
  isRecord(v) && (v.agentId === undefined || typeof v.agentId === "string") && (v.agentName === undefined || typeof v.agentName === "string") &&
  (!!v.agentId || !!v.agentName)
const isSharedLearning = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && typeof v.key === "string" && v.key !== "" && v.key !== "__proto__" && typeof v.value === "string"
const isLearningInput = (v: unknown): boolean =>
  isSharedLearning(v) &&
  (v.shareable === undefined || typeof v.shareable === "boolean")

/** Whether a mission envelope names its mission: a subject whose missionKey is a non-empty string. */
function hasMissionSubject(envelope: { subject?: unknown }): boolean {
  return isRecord(envelope.subject) && typeof envelope.subject.missionKey === "string" && envelope.subject.missionKey !== ""
}

const TRUST_LEVELS: ReadonlySet<string> = new Set<TrustLevel>(["family", "friend", "acquaintance", "stranger"])

/** The answer for a trust level friends doesn't know. The store would save such a level as its default, friend, so
 * the tools refuse it rather than report one level and keep another (#217). */
function invalidTrustLevel(level: string): DispatchResult {
  return {
    result: { ok: false, status: "invalid", message: `unrecognized trust level '${level}': use family, friend, acquaintance or stranger` },
    isError: true,
  }
}

/** Usage record_interaction can count: an object whose output_tokens is a whole number of 0 or more. */
function isUsage(usage: unknown): usage is UsageData {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return false
  const tokens = (usage as { output_tokens?: unknown }).output_tokens
  return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0
}

/** An outcome record_interaction can save: a non-empty missionId, a result of success, partial or failed, and a note
 * that is text when given. */
function isOutcomeInput(outcome: unknown): outcome is { missionId: string; result: "success" | "partial" | "failed" } {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return false
  const { missionId, result, note } = outcome as { missionId?: unknown; result?: unknown; note?: unknown }
  return typeof missionId === "string" && missionId.length > 0 && (result === "success" || result === "partial" || result === "failed") &&
    (note === undefined || typeof note === "string")
}

/** A grant-backed tool was called without a GrantStore wired (a store-only
 * embedding). The consent surface needs grant persistence, so report it cleanly
 * rather than guessing. */
const NO_GRANT_STORE = { ok: false, status: "unsupported", message: "no grant store configured (consent/share tools require one)" } as const

/** A mission-backed tool was called without a MissionStore wired (a store-only
 * embedding). The mission ledger needs mission persistence, so report it cleanly
 * rather than guessing. */
const NO_MISSION_STORE = { ok: false, status: "unsupported", message: "no mission store configured (mission tools require one)" } as const

/** An outbound envelope producer was called when no self identity could be resolved
 * (neither `controlContext.selfAgentId` nor a self record in `whoami(store)`). Refuse
 * rather than stamping `fromAgentId: ""` onto the wire (#224). */
const NO_SELF_IDENTITY = {
  ok: false,
  status: "no_self",
  message: "no self identity could be resolved; imprint an owner/family record (resolve_party) or set FRIENDS_AGENT_ID / selfAgentId before producing envelopes",
} as const

async function resolveSelfAgentId(
  store: FriendStore,
  controlContext?: ControlPlaneContext,
): Promise<string | null> {
  const configured = controlContext?.selfAgentId?.trim()
  if (configured) return configured
  const self = await whoami(store)
  return self.selfAgentId ?? self.selfFriendId ?? null
}

export async function dispatchTool(
  store: FriendStore,
  name: string,
  args: Args,
  grants?: GrantStore,
  missions?: MissionStore,
  audit?: AuditSink,
  controlContext?: ControlPlaneContext,
  living?: LivingContext,
): Promise<DispatchResult> {
  emitNervesEvent({
    component: "clients",
    event: "clients.mcp_dispatch",
    message: "dispatching friends mcp tool",
    meta: { tool: name },
  })

  // SECURITY (finding 3 / 3-A): resolve the WHO/WHENCE for an audited mutation. With
  // no explicit context, attribute to the stdio owner boundary (the only actor on an
  // owner-only stdio channel) rather than the generic "unknown".
  const auditActor = controlContext?.actor ?? STDIO_AGENT_ACTOR
  const auditOriginSense = controlContext?.originSense ?? STDIO_ORIGIN_SENSE

  switch (name) {
    case "resolve_party": {
      const provider = coerceString(args.provider) as IdentityProvider
      const externalId = coerceString(args.externalId)
      const tenantId = coerceOptionalString(args.tenantId)
      const displayName = coerceString(args.displayName) || "Unknown"
      const channel = coerceString(args.channel)
      const existing = await store.findByExternalId(provider, externalId, tenantId)
      const created = existing === null
      const resolved = await new FriendResolver(store, { provider, externalId, tenantId, displayName, channel }).resolve()
      return { result: { friend: resolved.friend, channel: resolved.channel, created }, isError: false }
    }

    case "describe_trust": {
      const friend = await store.get(coerceString(args.friendId))
      if (!friend) {
        return { result: { ok: false, status: "not_found", message: "friend record not found" }, isError: true }
      }
      const explanation = describeTrustContext({
        friend,
        channel: coerceString(args.channel) as Parameters<typeof describeTrustContext>[0]["channel"],
        isGroupChat: coerceBool(args.isGroupChat),
      })
      return { result: explanation, isError: false }
    }

    case "assess_standing": {
      // Pure read mirroring describe_trust: resolve the record, run the store-free
      // assessment, return the value. No rule injected at the boundary — the tool
      // uses DEFAULT_STANDING_RULE via the fn's `rule ?? DEFAULT` fallback. Never
      // writes trust; never produces a wire artifact.
      const friend = await store.get(coerceString(args.friendId))
      if (!friend) {
        return { result: { ok: false, status: "not_found", message: "friend record not found" }, isError: true }
      }
      return { result: assessStanding(friend), isError: false }
    }

    case "explain_standing": {
      const friend = await store.get(coerceString(args.friendId))
      if (!friend) {
        return { result: { ok: false, status: "not_found", message: "friend record not found" }, isError: true }
      }
      return { result: explainStanding(friend), isError: false }
    }

    case "get_friend": {
      const friend = await store.get(coerceString(args.friendId))
      if (!friend) {
        return { result: { ok: false, status: "not_found", message: "friend record not found" }, isError: true }
      }
      return { result: friend, isError: false }
    }

    case "list_friends": {
      if (args.trust !== undefined && (typeof args.trust !== "string" || !TRUST_LEVELS.has(args.trust))) {
        return invalidTrustLevel(String(args.trust))
      }
      if (args.kind !== undefined && args.kind !== "human" && args.kind !== "agent") {
        return {
          result: { ok: false, status: "invalid", message: `unrecognized kind '${String(args.kind)}': use human or agent` },
          isError: true,
        }
      }
      const limit = parseNonNegativeInt(args.limit)
      if (limit === "invalid") {
        return {
          result: { ok: false, status: "invalid", message: "limit must be a non-negative integer (0 or more)" },
          isError: true,
        }
      }
      const all = typeof store.listAll === "function" ? await store.listAll() : []
      let filtered = all
      if (args.trust !== undefined) filtered = filtered.filter((f) => f.trustLevel === args.trust)
      if (args.kind !== undefined) filtered = filtered.filter((f) => f.kind === args.kind)
      if (limit !== undefined) filtered = filtered.slice(0, limit)
      return { result: filtered, isError: false }
    }

    case "save_note": {
      const type = coerceString(args.type)
      // The library helper takes a typed `type` union; the MCP boundary validates
      // the raw string here so an unknown type is a clean `invalid` result
      // rather than garbage written under an undefined key.
      if (type !== "name" && type !== "tool_preference" && type !== "note") {
        return {
          result: { ok: false, status: "invalid", message: `unrecognized note type '${type}' — use name, tool_preference, or note` },
          isError: true,
        }
      }
      const result = await applyFriendNote(store, coerceString(args.friendId), {
        type,
        key: coerceOptionalString(args.key),
        content: coerceString(args.content),
        override: coerceBool(args.override),
        provenance: parseMaybeJson<NoteProvenance>(args.provenance),
      })
      return { result, isError: result.ok === false }
    }

    case "record_interaction": {
      const usage = parseMaybeJson<UsageData>(args.usage)
      const outcome = parseMaybeJson<{ missionId: string; result: "success" | "partial" | "failed"; note?: string; provenance?: NoteProvenance }>(args.outcome)
      const familiarityDelta = coerceInt(args.familiarityDelta)
      const provenance = parseMaybeJson<NoteProvenance>(args.provenance)

      if (args.usage === undefined && args.outcome === undefined) {
        return { result: { ok: true, status: "noop", message: "no usage or outcome provided" }, isError: false }
      }
      // Bad input answers invalid before anything is saved, rather than reading as success (#214).
      if (args.usage !== undefined && !isUsage(usage)) {
        return {
          result: { ok: false, status: "invalid", message: "usage must be an object whose output_tokens is a whole number of 0 or more" },
          isError: true,
        }
      }
      if (args.outcome !== undefined && !isOutcomeInput(outcome)) {
        return {
          result: { ok: false, status: "invalid", message: "outcome must be an object with a missionId and a result of success, partial or failed" },
          isError: true,
        }
      }
      const friend = await store.get(coerceString(args.friendId))
      if (!friend) {
        return { result: { ok: false, status: "not_found", message: "friend record not found" }, isError: true }
      }
      // Only an agent record keeps outcomes; on anyone else the store would drop the outcome it was told to save.
      if (outcome !== undefined && friend.kind !== "agent") {
        return {
          result: { ok: false, status: "invalid", message: "outcomes are kept only on agent records; record this one's usage without an outcome" },
          isError: true,
        }
      }

      // Writes go by the record's own id, so a friend named rather than given by uuid is saved too (#213).
      const combined: { ok: true; status: "recorded"; tokensAccumulated?: boolean; outcome?: unknown } = { ok: true, status: "recorded" }
      if (usage !== undefined) {
        combined.tokensAccumulated = await accumulateFriendTokens(store, friend.id, usage)
      }
      if (outcome !== undefined) {
        combined.outcome = await recordRelationshipOutcome(
          store,
          friend.id,
          { missionId: outcome.missionId, result: outcome.result, note: outcome.note, provenance: outcome.provenance ?? provenance },
          familiarityDelta,
        )
      }
      return { result: combined, isError: false }
    }

    case "upsert_group": {
      const groupExternalId = coerceString(args.groupExternalId).trim()
      const participants = listArg(args.participants, isGroupParticipant)
      if (groupExternalId === "" || participants === INVALID_LIST || (args.replaceMembers !== undefined && typeof args.replaceMembers !== "boolean") || (args.replaceMembers === true && participants === undefined)) {
        return {
          result: {
            ok: false,
            status: "invalid",
            message: `upsert_group needs a non-empty groupExternalId and participants [{ provider, externalId, displayName?, kind? }] with provider one of ${IDENTITY_PROVIDER_LIST}; replaceMembers must be boolean and requires the complete participants list`,
          },
          isError: true,
        }
      }
      if (args.replaceMembers === true) {
        if (!living) return NO_LIVING
        const members = await replaceRoster(living.store, groupExternalId, participants as GroupContextParticipant[])
        return { result: { ok: true, status: "replaced", room: groupExternalId, members }, isError: false }
      }
      const results = await upsertGroupContextParticipants({
        store,
        participants: (participants as GroupContextParticipant[] | undefined) ?? [],
        groupExternalId,
      })
      return { result: results, isError: false }
    }

    case "set_trust": {
      const trustLevel = coerceString(args.trustLevel)
      if (!TRUST_LEVELS.has(trustLevel)) return invalidTrustLevel(trustLevel)
      // SECURITY (finding 3): thread the audit sink + owner/sense context so the LIVE
      // trust mutation actually writes a control-plane record. With no sink wired,
      // setFriendTrust treats the ctx as a no-op (back-compat).
      const said = ownerSaid(args, auditActor)
      const vouchedBy = coerceString(args.vouchedBy).trim()
      const vouched = !said && vouchedBy !== ""
      const result = await setFriendTrust(store, coerceString(args.friendId), trustLevel as TrustLevel, {
        ...(audit ? { sink: audit } : {}),
        ...(said ? { source: said } : {}),
        ...(vouched ? { basis: "vouched" as const, source: { how: "vouched" as const, from: vouchedBy } } : {}),
        actor: auditActor,
        originSense: auditOriginSense,
      })
      return { result, isError: result.ok === false }
    }

    case "set_access": {
      const friendId = coerceString(args.friendId).trim()
      if (!friendId) {
        return {
          result: {
            ok: false,
            status: "invalid",
            message: "set_access needs friendId and at least one of admissionState, initiativePolicy, or capabilityProfileId",
          },
          isError: true,
        }
      }
      const senseType = controlContext?.senseType ?? "local"
      if (senseType !== "local") {
        return {
          result: {
            ok: false,
            status: "downgraded",
            message: "set_access commits inline only from a local owner session; ask the owner to apply this access change locally",
          },
          isError: true,
        }
      }
      const result = await setFriendAccess(
        store,
        friendId,
        {
          admissionState: args.admissionState as AdmissionState | undefined,
          initiativePolicy: args.initiativePolicy as InitiativePolicy | undefined,
          capabilityProfileId: args.capabilityProfileId as string | null | undefined,
        },
        {
          ...(audit ? { sink: audit } : {}),
          actor: auditActor,
          originSense: auditOriginSense,
        },
      )
      return { result, isError: result.ok === false }
    }

    case "link_identity": {
      // An empty id would be saved as ["", ""], and one under a provider friends doesn't know is outside the closed
      // provider set the rest of friends checks, yet both answered linked (#218).
      if (!isIdentityProvider(args.provider) || coerceString(args.externalId).trim() === "") {
        return {
          result: { ok: false, status: "invalid", message: `link_identity needs an externalId and a provider: one of ${IDENTITY_PROVIDER_LIST}` },
          isError: true,
        }
      }
      const result = await linkExternalId(store, coerceString(args.friendId), {
        provider: coerceString(args.provider) as IdentityProvider,
        externalId: coerceString(args.externalId),
        tenantId: coerceOptionalString(args.tenantId),
      })
      return { result, isError: result.ok === false }
    }

    case "unlink_identity": {
      const result = await unlinkExternalId(store, coerceString(args.friendId), {
        provider: coerceString(args.provider) as IdentityProvider,
        externalId: coerceString(args.externalId),
      })
      return { result, isError: result.ok === false }
    }

    case "onboard_agent": {
      if (args.trustLevel !== undefined && !TRUST_LEVELS.has(coerceString(args.trustLevel))) return invalidTrustLevel(String(args.trustLevel))
      const explicitTrustLevel = coerceOptionalString(args.trustLevel) as TrustLevel | undefined
      const name = coerceString(args.name).trim()
      const agentId = coerceString(args.agentId).trim()
      if (name === "" || agentId === "") {
        return { result: { ok: false, status: "invalid", message: "onboard_agent needs a name and an agentId" }, isError: true }
      }
      const record = await upsertAgentPeer(store, {
        name,
        agentId,
        trustLevel: explicitTrustLevel,
        source: ownerSaid(args, auditActor) ?? { how: "direct", by: auditActor },
        a2a: parseMaybeJson<AgentMeta["a2a"]>(args.a2a),
        mailbox: parseMaybeJson<{ repo: string; selfOutboxAgentId: string }>(args.mailbox),
        bundleName: coerceOptionalString(args.bundleName),
      })
      // SECURITY (finding 3): an owner-initiated trust SEAT (an explicit trustLevel) is
      // a control-plane trust mutation, so audit it through the wired sink. A cold
      // contact with no trustLevel falls to the safe `stranger` default (Bug A) — not
      // an owner trust decision — so it is left unaudited.
      if (audit && explicitTrustLevel !== undefined) {
        const targetDid = resolveAgentIdentity(record.agentMeta).did
        const auditRecord: ControlPlaneAuditRecord = {
          action: "set_trust",
          targetId: record.id,
          ...(targetDid !== undefined ? { targetDid } : {}),
          // The level the record actually holds: a pending DID reset ignores the request.
          level: record.trustLevel!,
          actor: auditActor,
          originSense: auditOriginSense,
          ts: record.updatedAt,
        }
        await audit.append(auditRecord)
      }
      if (record.trustRaiseIgnored) {
        return {
          result: {
            ...record,
            note: "The requested trust level was ignored because this peer's DID changed and its trust was reset. Use set_trust to raise it.",
          },
          isError: false,
        }
      }
      return { result: record, isError: false }
    }

    case "connect_to": {
      if (args.trustLevel !== undefined && !TRUST_LEVELS.has(coerceString(args.trustLevel))) return invalidTrustLevel(String(args.trustLevel))
      // An LLM-driven call links a new peer at stranger, keeps the level of one already known, and links at family only when the owner has explicitly confirmed it.
      const connectTrust = coerceOptionalString(args.trustLevel) as TrustLevel | undefined
      if (connectTrust === "family" && args.operatorConfirmed !== true) {
        return {
          result: { ok: false, status: "invalid", message: "linking an agent as family needs the owner's explicit approval: pass operatorConfirmed true once they have given it, or link at a lower level" },
          isError: true,
        }
      }
      // The management-sense control plane (p11 inc2, brick 8). The boundary stays
      // thin — coerce the peer handles + level, resolve the gate's management sense
      // (the stdio path is owner-only ⇒ `local`), and forward to the library, which
      // owns the authority gate + disambiguation + introduce + audit. `isError` reflects
      // ok===false (a `downgraded` / `needs_handle_or_introduction` result is an error
      // result like the other mutation cases).
      const result = await connectAgents(
        store,
        {
          peer: {
            agentId: coerceOptionalString(args.agentId),
            did: coerceOptionalString(args.did),
            name: coerceOptionalString(args.name),
          },
          // The stdio default is `local` (owner-only); a network transport supplies its
          // real senseType via controlContext. The proof's stdio path commits.
          senseType: controlContext?.senseType ?? "local",
          ...(controlContext?.membership ? { membership: controlContext.membership } : {}),
          trustLevel: connectTrust,
          source: { how: args.operatorConfirmed === true ? "owner" : "direct", by: auditActor },
          defaultTrustLevel: "stranger",
        },
        {
          ...(audit ? { audit } : {}),
          actor: auditActor,
          originSense: auditOriginSense,
        },
      )
      return { result, isError: result.ok === false }
    }

    case "whoami": {
      return { result: await whoami(store), isError: false }
    }

    case "channel_caps": {
      // A typo used to answer the defaults as if they were a real channel's (#225).
      const channel = coerceString(args.channel)
      if (!isKnownChannel(channel)) {
        return {
          result: { ok: false, status: "unknown_channel", message: `${channel === "" ? "channel is required" : `unknown channel '${channel}'`}: use one of ${knownChannels().join(", ")}` },
          isError: true,
        }
      }
      return { result: getChannelCapabilities(channel), isError: false }
    }

    case "observe": {
      if (!living) return NO_LIVING
      const events = parseMaybeJson<ObserveEvent[]>(args.events) ?? args.events
      const kind = coerceOptionalString(args.roomKind)
      if (kind !== undefined && kind !== "group" && kind !== "direct") {
        return { result: { ok: false, status: "invalid", message: "roomKind must be group or direct" }, isError: true }
      }
      return outcome(
        await observe(store, living.store, {
          room: { id: coerceString(args.room), name: coerceOptionalString(args.roomName), kind: kind as RoomKind | undefined },
          events: events as ObserveEvent[],
        }),
      )
    }

    case "perceive": {
      if (!living) return NO_LIVING
      return outcome(await perceive(store, living.store, { room: coerceString(args.room), self: coerceOptionalString(args.self), parts: args.parts === true }))
    }

    case "impressions": {
      if (!living) return NO_LIVING
      const room = coerceOptionalString(args.person)?.trim() ? coerceOptionalString(args.room)?.trim() || undefined : undefined
      const about = await subjectArg(store, room ? { person: args.person } : args)
      if (isDispatchResult(about)) return about
      return outcome(await askImpressions(store, living.store, { about, room, topic: coerceOptionalString(args.topic)?.trim() || undefined, askedBy: coerceOptionalString(args.askedBy) }))
    }

    case "correct": {
      if (!living) return NO_LIVING
      if (args.endsWhen !== undefined && typeof args.endsWhen !== "string") return { result: { ok: false, status: "invalid", message: "endsWhen must be the ending event in their words" }, isError: true }
      const about = await subjectArg(store, args)
      if (isDispatchResult(about)) return about
      const evidence = parseMaybeJson<{ room: string; observationId: string }>(args.evidence) ?? (args.evidence as { room: string; observationId: string } | undefined)
      if (evidence !== undefined && (typeof evidence.room !== "string" || typeof evidence.observationId !== "string")) {
        return { result: { ok: false, status: "invalid", message: "evidence must be { room, observationId }: where they said it" }, isError: true }
      }
      return outcome(
        await correctImpression(store, living.store, {
          about,
          text: coerceString(args.text),
          kind: coerceOptionalString(args.kind) as Parameters<typeof correctImpression>[2]["kind"],
          topic: coerceOptionalString(args.topic)?.trim() || undefined,
          replaces: selector(args.replaces),
          version: selector(args.version),
          askedBy: coerceOptionalString(args.askedBy),
          with: coerceOptionalString(args.with),
          secret: secretOf(args.secret),
          from: coerceOptionalString(args.from),
          until: coerceOptionalString(args.until),
          endsWhen: coerceOptionalString(args.endsWhen),
          evidence,
        }),
      )
    }

    case "forget": {
      if (!living) return NO_LIVING
      const about = await subjectArg(store, args)
      if (isDispatchResult(about)) return about
      return outcome(await forget(store, living.store, { about, impression: selector(args.impression), version: selector(args.version), askedBy: coerceOptionalString(args.askedBy) }))
    }

    case "keep_up": {
      if (!living) return NO_LIVING
      return outcome(await keepUp(store, living.store, { closed: args.closed === true, all: args.all === true }))
    }

    case "reflect": {
      if (!living) return NO_LIVING
      return outcome(
        await reflect(
          store,
          living.store,
          {
            room: coerceOptionalString(args.room),
            depth: coerceOptionalString(args.depth) as ThinkDepth | undefined,
            every: coerceOptionalString(args.every),
            proposals: args.proposals,
          },
          living.think,
        ),
      )
    }

    case "share_profile": {
      // De-stubbed producer. Self identity comes from controlContext.selfAgentId
      // or whoami (preferring a durable DID / a2a-agent id over a local uuid);
      // the subject is named by join key inside the library.
      if (!grants) return { result: NO_GRANT_STORE, isError: true }
      const scope = coerceString(args.scope)
      if (!isShareScope(scope)) {
        return {
          result: { ok: false, status: "invalid", message: `unrecognized scope '${scope}' — use name, identity, notes:safe, notes:all, or outcomes` },
          isError: true,
        }
      }
      const selfAgentId = await resolveSelfAgentId(store, controlContext)
      if (!selfAgentId) return { result: NO_SELF_IDENTITY, isError: true }
      const result = await prepareProfileShare(store, grants, {
        friendId: coerceString(args.friendId),
        toAgentId: coerceString(args.toAgentId),
        scope: scope as ShareScope,
        selfAgentId,
        proof: coerceOptionalString(args.proof),
      })
      return { result, isError: result.ok === false }
    }

    case "import_profile": {
      const envelope = parseMaybeJson<ProfileShareEnvelope>(args.envelope)
      if (!envelope || typeof envelope !== "object") {
        return { result: { ok: false, status: "invalid", message: "an envelope object is required" }, isError: true }
      }
      if (!isProfileShareSubject(envelope.subject)) {
        return {
          result: { ok: false, status: "invalid", message: "the envelope needs a subject whose externalIds is a list of { provider, externalId }" },
          isError: true,
        }
      }
      if (!isSharedPayload(envelope)) {
        return {
          result: { ok: false, status: "invalid", message: "the envelope's notes must be a list of { key, value } and its outcomes a list" },
          isError: true,
        }
      }
      const auth = await authenticateImport(store, envelope, coerceOptionalString(args.fromAgentId))
      if (!auth.ok) return { result: { ok: false, status: "unauthenticated", message: auth.message }, isError: true }
      const result = await importProfileShare(store, {
        envelope,
        fromAgentId: auth.fromAgentId,
        trustOfSource: auth.trustOfSource,
      }, { verifier: auth.verifier })
      return { result, isError: result.ok === false }
    }

    case "grant_share": {
      if (!grants) return { result: NO_GRANT_STORE, isError: true }
      const scope = coerceString(args.scope)
      if (!isShareScope(scope)) {
        return {
          result: { ok: false, status: "invalid", message: `unrecognized scope '${scope}' — use name, identity, notes:safe, notes:all, or outcomes` },
          isError: true,
        }
      }
      // An expiry the grant can't honour would make a grant that consents to nothing, or one that never expires.
      if (args.expiresAt !== undefined && (typeof args.expiresAt !== "string" || !isIsoDate(args.expiresAt))) {
        return { result: { ok: false, status: "invalid", message: "expiresAt must be an ISO date, such as 2027-01-01 or 2027-01-01T00:00:00Z" }, isError: true }
      }
      // Fork D compat seam (b): accept the new `subjectKey` arg, falling back to
      // the legacy `subjectFriendId` so old-arg callers (incl. the unmodified
      // examples) keep working. coerceString gives "" when an arg is absent, so
      // `||` selects subjectKey when present, else subjectFriendId.
      const grant = await grantShare(grants, {
        subjectKey: coerceString(args.subjectKey) || coerceString(args.subjectFriendId),
        recipientAgentId: coerceString(args.recipientAgentId),
        scope: scope as ShareScope,
        expiresAt: coerceOptionalString(args.expiresAt),
      })
      return { result: grant, isError: false }
    }

    case "revoke_share": {
      if (!grants) return { result: NO_GRANT_STORE, isError: true }
      const result = await revokeShare(grants, coerceString(args.grantId))
      return { result, isError: result.ok === false }
    }

    case "list_shares": {
      if (!grants) return { result: NO_GRANT_STORE, isError: true }
      // Fork D compat seam (b): accept `subjectKey`, falling back to the legacy
      // `subjectFriendId` filter arg.
      const result = await listShares(grants, {
        subjectKey: coerceOptionalString(args.subjectKey) ?? coerceOptionalString(args.subjectFriendId),
        recipientAgentId: coerceOptionalString(args.recipientAgentId),
        effectiveOnly: coerceBool(args.effectiveOnly),
      })
      return { result, isError: false }
    }

    case "record_mission": {
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      // Everything is checked before anything is written, so the answer is what was saved (#224).
      const participants = listArg(args.participants, isParticipant)
      const learnings = listArg(args.learnings, isLearningInput)
      const outcomes = listArg(args.outcomes, isOutcomeInput)
      // null means unset, as it does for the lists.
      const status = args.status === null ? undefined : args.status
      if (
        coerceString(args.missionKey).trim() === "" ||
        (status !== undefined && !(typeof status === "string" && MISSION_STATUSES.has(status))) ||
        participants === INVALID_LIST || learnings === INVALID_LIST || outcomes === INVALID_LIST
      ) {
        return {
          result: {
            ok: false,
            status: "invalid",
            message:
              "record_mission needs a missionKey; status, when given, is active, succeeded, partial, failed or abandoned; participants is a list of { agentId?, agentName? } naming at least one, learnings a list of { key, value }, and outcomes a list of { missionId, result } with result success, partial or failed (each a list or its JSON text)",
          },
          isError: true,
        }
      }
      const input: RecordMissionInput = {
        missionKey: coerceString(args.missionKey),
        title: coerceOptionalString(args.title),
        status: status as RecordMissionInput["status"],
        participants: participants as AgentAttribution[] | undefined,
        learnings: learnings as RecordMissionInput["learnings"],
        outcomes: outcomes as RecordMissionInput["outcomes"],
      }
      const record = await recordMission(missions, input)
      return { result: record, isError: false }
    }

    case "get_mission": {
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      const record = await missions.get(coerceString(args.missionId))
      if (!record) {
        return { result: { ok: false, status: "not_found", message: "mission record not found" }, isError: true }
      }
      return { result: record, isError: false }
    }

    case "list_missions": {
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      const limit = parseNonNegativeInt(args.limit)
      if (limit === "invalid") {
        return {
          result: { ok: false, status: "invalid", message: "limit must be a non-negative integer (0 or more)" },
          isError: true,
        }
      }
      const all = await missions.listAll()
      const result = limit !== undefined ? all.slice(0, limit) : all
      return { result, isError: false }
    }

    case "share_mission": {
      // Producer. Self identity comes from controlContext.selfAgentId or whoami;
      // the mission is named by its missionKey inside the library. Gated on BOTH a
      // MissionStore and a GrantStore (consent).
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      if (!grants) return { result: NO_GRANT_STORE, isError: true }
      const scope = coerceString(args.scope)
      if (scope !== "mission" && scope !== "outcomes") {
        return {
          result: { ok: false, status: "invalid", message: `unrecognized mission scope '${scope}' — use mission or outcomes` },
          isError: true,
        }
      }
      const selfAgentId = await resolveSelfAgentId(store, controlContext)
      if (!selfAgentId) return { result: NO_SELF_IDENTITY, isError: true }
      const result = await prepareMissionShare(missions, store, grants, {
        missionId: coerceString(args.missionId),
        toAgentId: coerceString(args.toAgentId),
        scope,
        selfAgentId,
        proof: coerceOptionalString(args.proof),
      })
      return { result, isError: result.ok === false }
    }

    case "import_mission": {
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      const envelope = parseMaybeJson<MissionShareEnvelope>(args.envelope)
      if (!envelope || typeof envelope !== "object") {
        return { result: { ok: false, status: "invalid", message: "an envelope object is required" }, isError: true }
      }
      const shared = envelope as { learnings?: unknown; outcomes?: unknown }
      if (
        !hasMissionSubject(envelope) ||
        (shared.learnings !== undefined && !(Array.isArray(shared.learnings) && shared.learnings.every(isSharedLearning))) ||
        (shared.outcomes !== undefined && !(Array.isArray(shared.outcomes) && shared.outcomes.every(isRecord)))
      ) {
        return {
          result: { ok: false, status: "invalid", message: "the envelope needs a subject with a missionKey; learnings, when given, a list of { key, value }, and outcomes a list" },
          isError: true,
        }
      }
      const auth = await authenticateImport(store, envelope, coerceOptionalString(args.fromAgentId))
      if (!auth.ok) return { result: { ok: false, status: "unauthenticated", message: auth.message }, isError: true }
      const result = await importMissionShare(missions, {
        envelope,
        fromAgentId: auth.fromAgentId,
        trustOfSource: auth.trustOfSource,
      }, { verifier: auth.verifier })
      return { result, isError: result.ok === false }
    }

    case "coordinate": {
      // Producer (brick 5). Self identity comes from controlContext.selfAgentId or
      // whoami; the mission is named by its missionKey inside the library. Gated on
      // BOTH a MissionStore and a GrantStore (consent via the "coordinate" scope).
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      if (!grants) return { result: NO_GRANT_STORE, isError: true }
      const intent = coerceString(args.intent)
      if (!isCoordinationIntent(intent)) {
        return {
          result: { ok: false, status: "invalid", message: `unrecognized coordination intent '${intent}' — use request, offer, accept, decline, or handoff` },
          isError: true,
        }
      }
      const proposedAssignee = parseMaybeJson<AgentAttribution>(args.proposedAssignee)
      if (intent === "handoff" && !isValidProposedAssignee(proposedAssignee)) {
        return {
          result: { ok: false, status: "invalid", message: "handoff requires proposedAssignee { agentId?, agentName? } naming at least one" },
          isError: true,
        }
      }
      const selfAgentId = await resolveSelfAgentId(store, controlContext)
      if (!selfAgentId) return { result: NO_SELF_IDENTITY, isError: true }
      const result = await prepareCoordination(missions, store, grants, {
        missionId: coerceString(args.missionId),
        toAgentId: coerceString(args.toAgentId),
        intent,
        note: coerceOptionalString(args.note),
        proposedAssignee,
        selfAgentId,
        // gap-1 (p11 inc2): an optional task-spec, meaningful only on a `request`. The
        // library mints the requestId + records the delegation first-party.
        task: parseMaybeJson<{ summary: string; details?: string; inputs?: Record<string, string> }>(args.task),
        proof: coerceOptionalString(args.proof),
      })
      return { result, isError: result.ok === false }
    }

    case "import_coordination": {
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      const envelope = parseMaybeJson<CoordinationEnvelope>(args.envelope)
      if (!envelope || typeof envelope !== "object") {
        return { result: { ok: false, status: "invalid", message: "an envelope object is required" }, isError: true }
      }
      const task = (envelope as { task?: unknown }).task
      if (
        !hasMissionSubject(envelope) ||
        !isCoordinationIntent(envelope.intent) ||
        !isBoundedCoordinationIssuedAt(envelope.issuedAt) ||
        (envelope.intent === "handoff" && !isValidProposedAssignee(envelope.proposedAssignee)) ||
        (task !== undefined && !(isRecord(task) && typeof task.requestId === "string" && task.requestId !== ""))
      ) {
        return {
          result: {
            ok: false,
            status: "invalid",
            message: "the envelope needs a subject with a missionKey, a valid intent, a valid non-future ISO issuedAt, a proposedAssignee for handoff, and a task, when given, with a requestId",
          },
          isError: true,
        }
      }
      const auth = await authenticateImport(store, envelope, coerceOptionalString(args.fromAgentId))
      if (!auth.ok) return { result: { ok: false, status: "unauthenticated", message: auth.message }, isError: true }
      const result = await importCoordination(missions, {
        envelope,
        fromAgentId: auth.fromAgentId,
        trustOfSource: auth.trustOfSource,
      }, { verifier: auth.verifier })
      return { result, isError: result.ok === false }
    }

    case "get_coordination": {
      // Read lens (brick 5), like get_mission: return the mission's coordination
      // sub-object (assignee + log), or the empty default when unset.
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      const record = await missions.get(coerceString(args.missionId))
      if (!record) {
        return { result: { ok: false, status: "not_found", message: "mission record not found" }, isError: true }
      }
      return { result: record.coordination ?? { assignee: undefined, log: [] }, isError: false }
    }

    case "send_result": {
      // Producer (gap-2): B returns its deliverable. Self identity comes from
      // controlContext.selfAgentId or whoami; the mission is named by its missionKey
      // inside the library. Gated on BOTH a MissionStore and a GrantStore (consent
      // via the "coordinate" scope).
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      if (!grants) return { result: NO_GRANT_STORE, isError: true }
      const requestId = coerceString(args.requestId)
      const deliverable = parseMaybeJson<{ summary: string; artifact?: string; outputs?: Record<string, string> }>(args.result)
      if (!isValidMissionRequestId(requestId) || !isValidMissionResultInput(deliverable)) {
        return {
          result: {
            ok: false,
            status: "invalid",
            message: "send_result needs a non-empty requestId and a result object { summary, artifact?, outputs? } with a non-empty summary",
          },
          isError: true,
        }
      }
      const selfAgentId = await resolveSelfAgentId(store, controlContext)
      if (!selfAgentId) return { result: NO_SELF_IDENTITY, isError: true }
      const result = await prepareMissionResult(missions, store, grants, {
        missionId: coerceString(args.missionId),
        toAgentId: coerceString(args.toAgentId),
        requestId,
        result: deliverable,
        selfAgentId,
        proof: coerceOptionalString(args.proof),
      })
      return { result, isError: result.ok === false }
    }

    case "import_result": {
      // Consumer (gap-2): A imports B's deliverable. Gated on the MissionStore, like
      // import_mission. An invalid/malformed envelope is a clean `invalid` result.
      if (!missions) return { result: NO_MISSION_STORE, isError: true }
      const envelope = parseMaybeJson<MissionResultEnvelope>(args.envelope)
      if (!envelope || typeof envelope !== "object") {
        return { result: { ok: false, status: "invalid", message: "an envelope object is required" }, isError: true }
      }
      // The import correlates on the envelope's requestId and lands the result under it, so the result must carry
      // the same one (or none) and a summary (#224).
      const deliverable = envelope.result as unknown as { requestId?: unknown; summary?: unknown } | undefined
      if (
        !hasMissionSubject(envelope) ||
        typeof envelope.requestId !== "string" || envelope.requestId === "" ||
        !deliverable || typeof deliverable !== "object" || typeof deliverable.summary !== "string" ||
        (deliverable.requestId !== undefined && deliverable.requestId !== envelope.requestId)
      ) {
        return {
          result: { ok: false, status: "invalid", message: "the envelope needs subject.missionKey, a requestId, and a result with a summary and the same requestId, as send_result produces" },
          isError: true,
        }
      }
      const auth = await authenticateImport(store, envelope, coerceOptionalString(args.fromAgentId))
      if (!auth.ok) return { result: { ok: false, status: "unauthenticated", message: auth.message }, isError: true }
      const result = await importMissionResult(missions, {
        envelope,
        fromAgentId: auth.fromAgentId,
        trustOfSource: auth.trustOfSource,
      }, { verifier: auth.verifier })
      return { result, isError: result.ok === false }
    }

    default: {
      // `unknown_door` is the stable code (Ouro AX's unknown-door); `error` keeps the text older clients read.
      return {
        result: { ok: false, status: "unknown_door", message: `Unknown tool: ${name}. Call one of the tools tools/list names.`, error: `Unknown tool: ${name}` },
        isError: true,
      }
    }
  }
}
