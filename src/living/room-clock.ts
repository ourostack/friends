// Which time zone a room keeps: the one it states, else the one most people in it share, else a guess from when it's busy.
import type { FriendReader } from "../store"
import type { FriendRecord } from "../types"
import { emptyActivity, inferTimeZone } from "./clock"
import { speakerZone, zoneOf } from "./impressions"
import { rosterParties } from "./roster"
import type { LivingStore } from "./store"
import type { PartyRef, RoomLog, RosterMember, Subject } from "./types"
import { AGENT } from "./types"

/** Who is in a room: on its roster, or without one, linked to it or seen in it. */
export async function roomParties(friends: FriendReader, roomId: string, log: RoomLog | null): Promise<Map<PartyRef, { friend: FriendRecord | null; member?: RosterMember }>> {
  if (log?.roster) return rosterParties(friends, log.roster.members)
  const linked = (await friends.listAll?.())?.filter((f) => f.externalIds.some((e) => e.externalId === roomId)) ?? []
  const parties = new Map<PartyRef, { friend: FriendRecord | null }>(linked.map((friend) => [friend.id, { friend }]))
  for (const o of log?.observations ?? []) for (const party of [o.from, ...(o.to ?? [])]) if (party !== AGENT && !parties.has(party)) parties.set(party, { friend: await friends.get(party) })
  return parties
}

/** The zone most of them share; the first one's when it's a tie. */
export function sharedZone(zones: readonly (string | undefined)[]): string | undefined {
  const counts = new Map<string, number>()
  for (const zone of zones) if (zone) counts.set(zone, (counts.get(zone) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/** A guess from the hours a room's messages come at. */
export function busyZone(observations: readonly { type: string; at: string }[]): string | undefined {
  const activity = emptyActivity()
  const days = new Set<number>()
  for (const o of observations) {
    if (o.type !== "message") continue
    const at = new Date(o.at)
    activity.utcHourCounts[at.getUTCHours()] += 1
    activity.messages += 1
    days.add(Math.floor(at.getTime() / 86_400_000))
  }
  activity.activeDays = days.size
  return inferTimeZone(activity) ?? undefined
}

/** The zone something is due in: `zoneOf`, or for a room that states none, the one `perceive` shows for it. */
export async function dueZone(friends: FriendReader, living: LivingStore, about: Subject, saidBy?: string): Promise<string | undefined> {
  const known = await zoneOf(living, about, saidBy)
  if (known || "person" in about) return known
  const log = await living.getRoom(about.room)
  const observations = log?.observations ?? []
  const senders = observations.map((o) => (o.type === "message" ? o.from : ""))
  const latestFirst = [...(await roomParties(friends, about.room, log)).keys()].sort((a, b) => senders.lastIndexOf(b) - senders.lastIndexOf(a))
  return sharedZone(await Promise.all(latestFirst.map((party) => speakerZone(living, party)))) ?? busyZone(observations)
}
