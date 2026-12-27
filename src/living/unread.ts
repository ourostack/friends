// What reflection has read of a room. Two copies of one agent share a room, and one can have read up to 10:00 before it
// gets what the other heard at 9:55. So a room notes how far it was read for each copy that heard something.
import type { Observation, RoomLog } from "./types"

/** A room's observations no pass has read, oldest first. */
export function waitingIn(room: RoomLog | null): Observation[] {
  const { lastReflectedAt = "", read, observations = [] } = room ?? {}
  return observations.filter((o) => o.at > (o.by === undefined || !read ? lastReflectedAt : (read[o.by] ?? ""))).sort((a, b) => a.at.localeCompare(b.at))
}

/** For each copy, the last observation it heard that a pass reading this log up to `until` read. */
export function readUpTo(room: RoomLog, until: string): Record<string, string> {
  const read: Record<string, string> = {}
  for (const { by, at } of room.observations) if (by !== undefined && at <= until && at > (read[by] ?? "")) read[by] = at
  return read
}

/** The room read up to `until`, or further when another pass already got there. */
export function markRead(room: RoomLog | null, until: string, seen: Record<string, string> = {}): RoomLog | null {
  if (!room) return null
  const read = { ...room.read }
  for (const [by, at] of Object.entries(seen)) read[by] = [read[by] ?? "", at].sort()[1]
  return { ...room, lastReflectedAt: [room.lastReflectedAt ?? "", until].sort()[1], read, briefedUntil: undefined, briefed: undefined }
}
