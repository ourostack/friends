// setFriendAccess — control-plane mutation for independent access fields
// (admissionState, initiativePolicy, capabilityProfileId) without touching trustLevel.
import { retryOnStale } from "./record-update"
import { emitNervesEvent } from "./observability"
import type { FriendStore } from "./store"
import type { AdmissionState, FriendRecord, InitiativePolicy } from "./types"
import type { FriendOpResult } from "./results"
import type { AuditSink, ControlPlaneAuditRecord } from "./audit"
import { resolveAgentIdentity } from "./identity"

const ADMISSION_STATES: ReadonlySet<string> = new Set<AdmissionState>(["unverified", "active", "revoked"])
const INITIATIVE_POLICIES: ReadonlySet<string> = new Set<InitiativePolicy>([
  "none",
  "reactive_only",
  "request_follow_up_only",
  "proactive",
])

export function isAdmissionState(value: unknown): value is AdmissionState {
  return typeof value === "string" && ADMISSION_STATES.has(value)
}

export function isInitiativePolicy(value: unknown): value is InitiativePolicy {
  return typeof value === "string" && INITIATIVE_POLICIES.has(value)
}

export interface SetFriendAccessInput {
  admissionState?: AdmissionState
  initiativePolicy?: InitiativePolicy
  /** Non-empty string to set a capability profile, or `null` to clear it. */
  capabilityProfileId?: string | null
}

export interface SetFriendAccessContext {
  actor?: string
  originSense?: string
  sink?: AuditSink
}

export async function setFriendAccess(
  store: FriendStore,
  friendId: string,
  input: SetFriendAccessInput,
  ctx?: SetFriendAccessContext,
): Promise<FriendOpResult> {
  return retryOnStale(async () => {
  emitNervesEvent({
    component: "friends",
    event: "friends.access_set",
    message: "set friend access",
    meta: {
      hasAdmissionState: input.admissionState !== undefined,
      hasInitiativePolicy: input.initiativePolicy !== undefined,
      hasCapabilityProfileId: input.capabilityProfileId !== undefined,
    },
  })

  if (
    input.admissionState === undefined &&
    input.initiativePolicy === undefined &&
    input.capabilityProfileId === undefined
  ) {
    return {
      ok: false,
      status: "invalid",
      message: "set_access needs at least one of admissionState, initiativePolicy, or capabilityProfileId",
    }
  }

  if (input.admissionState !== undefined && !isAdmissionState(input.admissionState)) {
    return {
      ok: false,
      status: "invalid",
      message: `unrecognized admissionState '${String(input.admissionState)}': use unverified, active, or revoked`,
    }
  }

  if (input.initiativePolicy !== undefined && !isInitiativePolicy(input.initiativePolicy)) {
    return {
      ok: false,
      status: "invalid",
      message: `unrecognized initiativePolicy '${String(input.initiativePolicy)}': use none, reactive_only, request_follow_up_only, or proactive`,
    }
  }

  let normalizedCap: string | null | undefined
  if (input.capabilityProfileId === null) {
    normalizedCap = null
  } else if (input.capabilityProfileId !== undefined) {
    const trimmed = typeof input.capabilityProfileId === "string" ? input.capabilityProfileId.trim() : ""
    if (!trimmed) {
      return {
        ok: false,
        status: "invalid",
        message: "capabilityProfileId must be a non-empty string or null to clear it",
      }
    }
    normalizedCap = trimmed
  }

  const current = await store.get(friendId)
  if (!current) {
    return { ok: false, status: "not_found", message: "friend record not found" }
  }

  const grantsAuthority =
    input.admissionState === "active" ||
    (input.initiativePolicy !== undefined && input.initiativePolicy !== "none") ||
    typeof normalizedCap === "string"

  if (current.trustReset !== undefined && grantsAuthority) {
    return {
      ok: false,
      status: "conflict_requires_operator",
      message: "this peer has a pending DID trust reset; only lock-down access changes are allowed until trust is raised with set_trust",
    }
  }

  const updatedAt = new Date().toISOString()
  const { capabilityProfileId: _cleared, ...withoutCap } = current
  const base: FriendRecord = normalizedCap === null ? withoutCap : current
  const updated: FriendRecord = {
    ...base,
    ...(input.admissionState !== undefined ? { admissionState: input.admissionState } : {}),
    ...(input.initiativePolicy !== undefined ? { initiativePolicy: input.initiativePolicy } : {}),
    ...(typeof normalizedCap === "string" ? { capabilityProfileId: normalizedCap } : {}),
    updatedAt,
  }

  await store.put(updated.id, updated, { expectedGeneration: current.recordGeneration, accessDecision: true })

  if (ctx?.sink) {
    const targetDid = resolveAgentIdentity(current.agentMeta).did
    const record: ControlPlaneAuditRecord = {
      action: "set_access",
      targetId: current.id,
      ...(targetDid !== undefined ? { targetDid } : {}),
      level: current.trustLevel ?? "stranger",
      ...(input.admissionState !== undefined ? { admissionState: input.admissionState } : {}),
      ...(input.initiativePolicy !== undefined ? { initiativePolicy: input.initiativePolicy } : {}),
      ...(normalizedCap !== undefined ? { capabilityProfileId: normalizedCap } : {}),
      actor: ctx.actor ?? "unknown",
      ...(ctx.originSense !== undefined ? { originSense: ctx.originSense } : {}),
      ts: updatedAt,
    }
    await ctx.sink.append(record)
  }

  return { ok: true, status: "updated", record: updated }
  })
}
