import { randomUUID } from "node:crypto"

import { emitNervesEvent } from "./observability"
import { retryOnStale } from "./record-update"
import { canTakeDefaultTrust } from "./trust-source"
import type { FriendStore } from "./store"
import type { AgentMeta, FriendRecord, IdentityProvider, TrustLevel, TrustSource } from "./types"

const CURRENT_SCHEMA_VERSION = 1

export interface GroupContextParticipant {
  provider: IdentityProvider
  externalId: string
  displayName?: string
  kind?: "human" | "agent"
}

export interface GroupContextUpsertResult {
  friendId: string
  name: string
  trustLevel: TrustLevel
  created: boolean
  updated: boolean
  addedGroupExternalId: boolean
}

function normalizeDisplayName(externalId: string, displayName?: string): string {
  const trimmed = displayName?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : externalId
}

function buildNameNotes(name: string, now: string): FriendRecord["notes"] {
  return name !== "Unknown"
    ? { name: { value: name, savedAt: now } }
    : {}
}

function dedupeParticipants(participants: GroupContextParticipant[]): GroupContextParticipant[] {
  const deduped = new Map<string, GroupContextParticipant>()
  for (const participant of participants) {
    if (!participant || typeof participant.externalId !== "string") {
      throw new Error("group participant must include a string externalId")
    }
    const externalId = participant.externalId.trim()
    if (!externalId) continue
    const key = `${participant.provider}:${externalId}`
    if (!deduped.has(key)) {
      deduped.set(key, {
        ...participant,
        externalId,
        displayName: participant.displayName?.trim() || undefined,
      })
    }
  }
  return Array.from(deduped.values())
}

function createGroupExternalId(provider: IdentityProvider, groupExternalId: string, linkedAt: string) {
  return {
    provider,
    externalId: groupExternalId,
    linkedAt,
  }
}

function isAgentParticipant(participant: GroupContextParticipant, existing?: FriendRecord): boolean {
  return participant.provider === "a2a-agent" || participant.kind === "agent" || existing?.kind === "agent"
}

function buildDefaultAgentMeta(bundleName: string, participant: GroupContextParticipant): AgentMeta {
  return {
    bundleName,
    familiarity: 0,
    sharedMissions: [],
    outcomes: [],
    ...(participant.provider === "a2a-agent" ? { a2a: { agentId: participant.externalId } } : {}),
  }
}

function shouldPromoteToAcquaintance(friend: FriendRecord, participant: GroupContextParticipant): boolean {
  // Cold agents, records whose DID reset is pending, and strangers somebody chose to keep as
  // strangers stay at stranger until the owner raises trust.
  if (isAgentParticipant(participant, friend)) return false
  return canTakeDefaultTrust(friend)
}

function sharedGroupSource(groupExternalId: string, at: string): TrustSource {
  return { level: "acquaintance", how: "shared_group", at, from: groupExternalId }
}

function createAcquaintanceRecord(
  participant: GroupContextParticipant,
  groupExternalId: string,
  linkedAt: string,
): FriendRecord {
  const name = normalizeDisplayName(participant.externalId, participant.displayName)
  return {
    id: randomUUID(),
    name,
    role: "acquaintance",
    trustLevel: "acquaintance",
    trustSource: sharedGroupSource(groupExternalId, linkedAt),
    connections: [],
    externalIds: [
      {
        provider: participant.provider,
        externalId: participant.externalId,
        linkedAt,
      },
      createGroupExternalId(participant.provider, groupExternalId, linkedAt),
    ],
    tenantMemberships: [],
    toolPreferences: {},
    notes: buildNameNotes(name, linkedAt),
    totalTokens: 0,
    createdAt: linkedAt,
    updatedAt: linkedAt,
    schemaVersion: CURRENT_SCHEMA_VERSION,
  }
}

function createAgentRecord(
  participant: GroupContextParticipant,
  groupExternalId: string,
  linkedAt: string,
): FriendRecord {
  const name = normalizeDisplayName(participant.externalId, participant.displayName)
  return {
    id: randomUUID(),
    name,
    role: "agent-peer",
    trustLevel: "stranger",
    connections: [],
    externalIds: [
      {
        provider: participant.provider,
        externalId: participant.externalId,
        linkedAt,
      },
      createGroupExternalId(participant.provider, groupExternalId, linkedAt),
    ],
    tenantMemberships: [],
    toolPreferences: {},
    notes: buildNameNotes(name, linkedAt),
    totalTokens: 0,
    createdAt: linkedAt,
    updatedAt: linkedAt,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    kind: "agent",
    agentMeta: buildDefaultAgentMeta(name, participant),
  }
}

async function upsertParticipant(
  store: FriendStore,
  participant: GroupContextParticipant,
  groupExternalId: string,
  linkedAt: string,
): Promise<GroupContextUpsertResult> {
  const existing = await store.findByExternalId(participant.provider, participant.externalId)

  if (!existing) {
    const created = isAgentParticipant(participant)
      ? createAgentRecord(participant, groupExternalId, linkedAt)
      : createAcquaintanceRecord(participant, groupExternalId, linkedAt)
    await store.put(created.id, created)
    return {
      friendId: created.id,
      name: created.name,
      trustLevel: created.trustLevel!,
      created: true,
      updated: false,
      addedGroupExternalId: true,
    }
  }

  const hasGroupExternalId = existing.externalIds.some((externalId) => externalId.externalId === groupExternalId)
  const isAgent = isAgentParticipant(participant, existing)
  const promoteToAcquaintance = shouldPromoteToAcquaintance(existing, participant)
  const needsAgentShape = isAgent && (existing.kind !== "agent" || existing.agentMeta === undefined)
  // Fall back to stranger when trustLevel is missing so writing the record never normalizes it to friend.
  const trustLevel: TrustLevel = promoteToAcquaintance
    ? "acquaintance"
    : existing.trustLevel ?? "stranger"
  const role = promoteToAcquaintance
    ? "acquaintance"
    : needsAgentShape
      ? "agent-peer"
      : existing.role

  const updatedExternalIds = hasGroupExternalId
    ? existing.externalIds
    : [...existing.externalIds, createGroupExternalId(participant.provider, groupExternalId, linkedAt)]

  const updated = promoteToAcquaintance || !hasGroupExternalId || needsAgentShape || existing.trustLevel === undefined
  const record: FriendRecord = updated
    ? {
        ...existing,
        role,
        trustLevel,
        ...(promoteToAcquaintance ? { trustSource: sharedGroupSource(groupExternalId, linkedAt) } : {}),
        ...(isAgent
          ? {
              kind: "agent" as const,
              agentMeta: existing.agentMeta ?? buildDefaultAgentMeta(existing.name, participant),
            }
          : {}),
        externalIds: updatedExternalIds,
        updatedAt: linkedAt,
      }
    : existing

  if (updated) {
    await store.put(record.id, record, { expectedGeneration: existing.recordGeneration })
  }

  return {
    friendId: record.id,
    name: record.name,
    trustLevel,
    created: false,
    updated,
    addedGroupExternalId: !hasGroupExternalId,
  }
}

export async function upsertGroupContextParticipants(input: {
  store: FriendStore
  participants: GroupContextParticipant[]
  groupExternalId: string
  now?: () => string
}): Promise<GroupContextUpsertResult[]> {
  emitNervesEvent({
    component: "friends",
    event: "friends.group_context_upsert_start",
    message: "upserting shared-group participant context",
    meta: {
      participantCount: input.participants.length,
      hasGroupExternalId: input.groupExternalId.trim().length > 0,
    },
  })

  const groupExternalId = input.groupExternalId.trim()
  if (!groupExternalId) {
    return []
  }

  const now = input.now ?? (() => new Date().toISOString())
  const participants = dedupeParticipants(input.participants)
  const results: GroupContextUpsertResult[] = []

  for (const participant of participants) {
    // Read again on a stale write, so a level chosen meanwhile is never overwritten.
    results.push(await retryOnStale(() => upsertParticipant(input.store, participant, groupExternalId, now())))
  }

  emitNervesEvent({
    component: "friends",
    event: "friends.group_context_upsert_end",
    message: "upserted shared-group participant context",
    meta: {
      participantCount: participants.length,
      updatedCount: results.filter((result) => result.created || result.updated).length,
    },
  })

  return results
}
