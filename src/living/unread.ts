// What was read of a room, by the agent and by reflection. That follows the order friends was told of things, since one
// told late, with the time it really happened, was read by nobody before that, unless the agent's `read` says it was. Two
// copies of one agent share a room, and one can have read up to 10:00 before it gets what the other heard at 9:55. So a
// room notes how far it was read for each copy that heard something.
import type { Observation, RoomLog } from "./types"

/** Where it comes in the order friends was told. */
export const toldAt = (o: Observation): string => o.told ?? o.at

/** For an observation being added: its place after all that was told before, unless its own time says so already. It's
 * when friends was told, so that what another copy wrote before that doesn't count as an answer to it. */
export function toldAfter(at: string, now: Date, observations: readonly Observation[], room: Partial<RoomLog> = {}): { told?: string } {
  const { lastReflectedAt = "", briefedUntil = "", read = {}, briefed = {} } = room
  // The marks count too: what they were taken from can be forgotten since.
  const last = [lastReflectedAt, briefedUntil, ...Object.values(read), ...Object.values(briefed), ...observations.map(toldAt)].reduce((a, b) => (a > b ? a : b))
  return at > last ? {} : { told: new Date(Math.max(Date.parse(last) + 1, now.getTime())).toISOString() }
}

/** A room's observations no pass has read, in the order they were told. */
export function waitingIn(room: RoomLog | null): Observation[] {
  const { lastReflectedAt = "", read, observations = [] } = room ?? {}
  return observations.filter((o) => toldAt(o) > (o.by === undefined || !read ? lastReflectedAt : (read[o.by] ?? ""))).sort((a, b) => toldAt(a).localeCompare(toldAt(b)))
}

/** For each copy, the last observation it heard that a pass reading this log up to `until` read. */
export function readUpTo(room: RoomLog, until: string): Record<string, string> {
  const read: Record<string, string> = {}
  for (const o of room.observations) if (o.by !== undefined && toldAt(o) <= until && toldAt(o) > (read[o.by] ?? "")) read[o.by] = toldAt(o)
  return read
}

/** The room read up to `until`, or further when another pass already got there. */
export function markRead(room: RoomLog | null, until: string, seen: Record<string, string> = {}): RoomLog | null {
  if (!room) return null
  const read = { ...room.read }
  for (const [by, at] of Object.entries(seen)) read[by] = [read[by] ?? "", at].sort()[1]
  return { ...room, lastReflectedAt: [room.lastReflectedAt ?? "", until].sort()[1], read, briefedUntil: undefined, briefed: undefined }
}
