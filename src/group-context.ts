import { randomUUID } from "node:crypto"

import { emitNervesEvent } from "./observability"
import type { FriendStore } from "./store"
import type { AgentMeta, FriendRecord, IdentityProvider, TrustLevel } from "./types"
import type { LivingStore } from "./living/store"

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
  // Cold agents and records whose DID reset is pending stay at stranger until the owner raises trust.
  if (isAgentParticipant(participant, friend)) return false
  return (friend.trustLevel ?? "stranger") === "stranger" && friend.trustReset === undefined
}

function createAcquaintanceRecord(
  participant: GroupContextParticipant,
  groupExternalId: string,
  linkedAt: string,
  rosterOnly = false,
): FriendRecord {
  const name = normalizeDisplayName(participant.externalId, participant.displayName)
  return {
    id: randomUUID(),
    name,
    role: rosterOnly ? "stranger" : "acquaintance",
    trustLevel: rosterOnly ? "stranger" : "acquaintance",
    connections: [],
    externalIds: [
      {
        provider: participant.provider,
        externalId: participant.externalId,
        linkedAt,
      },
      ...(!rosterOnly ? [createGroupExternalId(participant.provider, groupExternalId, linkedAt)] : []),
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
  rosterOnly = false,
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
      ...(!rosterOnly ? [createGroupExternalId(participant.provider, groupExternalId, linkedAt)] : []),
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

export async function upsertGroupContextParticipants(input: {
  store: FriendStore
  participants: GroupContextParticipant[]
  groupExternalId: string
  now?: () => string
  roster?: LivingStore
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
    const linkedAt = now()
    const existing = await input.store.findByExternalId(participant.provider, participant.externalId)

    if (!existing) {
      const created = isAgentParticipant(participant)
        ? createAgentRecord(participant, groupExternalId, linkedAt, !!input.roster)
        : createAcquaintanceRecord(participant, groupExternalId, linkedAt, !!input.roster)
      await input.store.put(created.id, created)
      results.push({
        friendId: created.id,
        name: created.name,
        trustLevel: created.trustLevel!,
        created: true,
        updated: false,
        addedGroupExternalId: !input.roster,
      })
      continue
    }

    const hasGroupExternalId = existing.externalIds.some((externalId) => externalId.externalId === groupExternalId)
    const isAgent = isAgentParticipant(participant, existing)
    if (input.roster) {
      results.push({
        friendId: existing.id, name: existing.name, trustLevel: existing.trustLevel ?? "stranger",
        created: false, updated: false, addedGroupExternalId: false,
      })
      continue
    }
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
      await input.store.put(record.id, record)
    }

    results.push({
      friendId: record.id,
      name: record.name,
      trustLevel,
      created: false,
      updated,
      addedGroupExternalId: !hasGroupExternalId,
    })
  }

  if (input.roster) {
    const updatedAt = now()
    await input.roster.updateRoom(groupExternalId, (room) => ({
      ...(room ?? { id: groupExternalId, kind: "group" as const, observations: [], createdAt: updatedAt }),
      roster: { members: [...new Set(results.map((result) => result.friendId))], updatedAt },
    }))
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
