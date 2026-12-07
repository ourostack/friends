// setRelationshipPreference / removeRelationshipPreference — first-party
// mutations for FriendRecord.relationshipPolicy (versioned, provenance-tagged
// preferences with optional expiry).
import { retryOnStale } from "./record-update"
import { emitNervesEvent } from "./observability"
import { isIsoDate } from "./grants"
import type { FriendStore } from "./store"
import type { FriendOpResult } from "./results"
import type {
  FriendRecord,
  RelationshipPolicy,
  RelationshipPolicyPreference,
  RelationshipPolicyPrimitive,
  RelationshipPolicyProvenance,
} from "./types"

const PROVENANCE_RANK: Record<RelationshipPolicyProvenance, number> = {
  default: 1,
  observed: 2,
  stated: 3,
}

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])

export function isRelationshipPolicyProvenance(value: unknown): value is RelationshipPolicyProvenance {
  return value === "stated" || value === "observed" || value === "default"
}

export function isRelationshipPolicyPrimitive(value: unknown): value is RelationshipPolicyPrimitive {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
}

function normalizePreferenceKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return null
  return trimmed
}

function normalizeCanonicalExpiresAt(raw: unknown): string | null {
  if (typeof raw !== "string" || !isIsoDate(raw)) return null
  const year = Number(raw.slice(0, 4))
  const month = Number(raw.slice(5, 7))
  const day = Number(raw.slice(8, 10))
  const calendar = new Date(Date.UTC(year, month - 1, day))
  if (calendar.getUTCMonth() + 1 !== month) return null
  return new Date(Date.parse(raw)).toISOString()
}

export interface SetRelationshipPreferenceInput {
  key: string
  value: RelationshipPolicyPrimitive
  provenance: RelationshipPolicyProvenance
  source: string
  expiresAt?: string
  override?: boolean
}

export interface RemoveRelationshipPreferenceInput {
  key: string
}

export async function setRelationshipPreference(
  store: FriendStore,
  friendId: string,
  input: SetRelationshipPreferenceInput,
  now: Date = new Date(),
): Promise<FriendOpResult> {
  return retryOnStale(async () => {
  emitNervesEvent({
    component: "friends",
    event: "friends.relationship_preference_set",
    message: "set relationship preference",
    meta: { provenance: input.provenance },
  })

  const key = normalizePreferenceKey(input.key)
  if (!key) {
    return {
      ok: false,
      status: "invalid",
      message: "key must be a non-empty string and not __proto__, constructor, or prototype",
    }
  }
  if (!isRelationshipPolicyPrimitive(input.value)) {
    return {
      ok: false,
      status: "invalid",
      message: "value must be a string, boolean, or finite number",
    }
  }
  if (!isRelationshipPolicyProvenance(input.provenance)) {
    return {
      ok: false,
      status: "invalid",
      message: "provenance must be stated, observed, or default",
    }
  }
  const source = typeof input.source === "string" ? input.source.trim() : ""
  if (!source) {
    return {
      ok: false,
      status: "invalid",
      message: "source must be a non-empty string",
    }
  }
  let expiresAt: string | undefined
  if (input.expiresAt !== undefined) {
    const canonical = normalizeCanonicalExpiresAt(input.expiresAt)
    if (!canonical) {
      return {
        ok: false,
        status: "invalid",
        message: "expiresAt must be a valid ISO date without calendar rollover",
      }
    }
    expiresAt = canonical
  }

  const current = await store.get(friendId)
  if (!current) {
    return { ok: false, status: "not_found", message: "friend record not found" }
  }

  const policy: RelationshipPolicy = current.relationshipPolicy ?? {
    schemaVersion: 1,
    version: 0,
    preferences: {},
  }
  const existing = Object.hasOwn(policy.preferences, key) ? policy.preferences[key] : undefined
  const isActive =
    existing !== undefined &&
    (existing.expiresAt === undefined || Date.parse(existing.expiresAt) > now.getTime())

  if (isActive && PROVENANCE_RANK[input.provenance] < PROVENANCE_RANK[existing.provenance] && !input.override) {
    return {
      ok: false,
      status: "override_required",
      message: `preference '${key}' has active ${existing.provenance} provenance (outranks ${input.provenance}); pass override true to replace it`,
    }
  }

  const nextPreference: RelationshipPolicyPreference = {
    value: input.value,
    provenance: input.provenance,
    version: (existing?.version ?? 0) + 1,
    source,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }

  const updated: FriendRecord = {
    ...current,
    relationshipPolicy: {
      schemaVersion: 1,
      version: policy.version + 1,
      preferences: {
        ...policy.preferences,
        [key]: nextPreference,
      },
    },
    updatedAt: now.toISOString(),
  }

  await store.put(updated.id, updated, { expectedGeneration: current.recordGeneration })
  return { ok: true, status: "saved", record: updated }
  })
}

export async function removeRelationshipPreference(
  store: FriendStore,
  friendId: string,
  input: RemoveRelationshipPreferenceInput,
  now: Date = new Date(),
): Promise<FriendOpResult> {
  return retryOnStale(async () => {
  emitNervesEvent({
    component: "friends",
    event: "friends.relationship_preference_removed",
    message: "removed relationship preference",
    meta: {},
  })

  const key = normalizePreferenceKey(input.key)
  if (!key) {
    return {
      ok: false,
      status: "invalid",
      message: "key must be a non-empty string and not __proto__, constructor, or prototype",
    }
  }

  const current = await store.get(friendId)
  if (!current) {
    return { ok: false, status: "not_found", message: "friend record not found" }
  }

  const policy: RelationshipPolicy = current.relationshipPolicy ?? {
    schemaVersion: 1,
    version: 0,
    preferences: {},
  }
  if (!Object.hasOwn(policy.preferences, key)) {
    return {
      ok: true,
      status: "noop",
      message: `preference '${key}' is not set`,
      record: current,
    }
  }

  const preferences: Record<string, RelationshipPolicyPreference> = {}
  for (const [k, v] of Object.entries(policy.preferences)) {
    if (k !== key) preferences[k] = v
  }

  const updated: FriendRecord = {
    ...current,
    relationshipPolicy: {
      schemaVersion: 1,
      version: policy.version + 1,
      preferences,
    },
    updatedAt: now.toISOString(),
  }

  await store.put(updated.id, updated, { expectedGeneration: current.recordGeneration })
  return { ok: true, status: "updated", record: updated }
  })
}
