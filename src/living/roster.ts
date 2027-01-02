// A room's roster: everyone the harness says is in it, whether or not they have spoken. It is kept as the harness's own
// handles and makes no friend records, so it never decides who anyone is or how far they are trusted.
import { emitNervesEvent } from "../observability"
import { AmbiguousIdentityError } from "../store"
import type { FriendReader } from "../store"
import type { FriendRecord } from "../types"
import type { LivingStore } from "./store"
import type { PartyRef, RosterMember } from "./types"

/** Replaces who is in the room with `members`, the complete list; returns how many it now has. */
export async function replaceRoster(living: LivingStore, room: string, members: readonly RosterMember[], now = new Date()): Promise<number> {
  const updatedAt = now.toISOString()
  const byHandle = new Map<PartyRef, RosterMember>()
  for (const { provider, externalId, displayName, kind } of members) {
    const id = externalId.trim()
    const name = displayName?.replace(/\s+/g, " ").trim()
    byHandle.set(`${provider}:${id}`, { provider, externalId: id, ...(name ? { displayName: name } : {}), ...(kind ? { kind } : {}) })
  }
  const roster = { members: [...byHandle.values()], updatedAt }
  await living.updateRoom(room, (log) => ({ ...(log ?? { id: room, kind: "group" as const, observations: [], createdAt: updatedAt }), roster }))
  emitNervesEvent({ component: "friends", event: "friends.roster_replaced", message: "replaced a room's roster", meta: { members: roster.members.length } })
  return roster.members.length
}

export interface RosterParty {
  friend: FriendRecord | null
  /** What the harness said about them, for someone with no friend record. */
  member: RosterMember
}

/** Everyone on a roster, by friend id, or by handle for someone with no friend record or whose handle two records hold. */
export async function rosterParties(friends: FriendReader, members: readonly RosterMember[]): Promise<Map<PartyRef, RosterParty>> {
  const found = await Promise.all(members.map(async (member): Promise<[PartyRef, RosterParty]> => {
    const friend = await friends.findByExternalId(member.provider, member.externalId).catch((error: unknown) => {
      if (error instanceof AmbiguousIdentityError) return null
      throw error
    })
    return [friend?.id ?? `${member.provider}:${member.externalId}`, { friend, member }]
  }))
  return new Map(found)
}
