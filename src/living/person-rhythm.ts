// Keeping a person's time zone current: each message they write adds to their hour counts, and their zone is read
// again from those counts. A stated zone (from a sense, or their own words) stays put.
import { emptyActivity, inferTimeZone } from "./clock"
import type { PersonRhythm } from "./types"

const DAY_MS = 24 * 60 * 60 * 1000

function blank(friendId: string, now: Date): PersonRhythm {
  return { schemaVersion: 1, friendId, ...emptyActivity(), updatedAt: now.toISOString() }
}

/** Read the zone again from the counts, unless someone stated it or anything but activity set it. */
function reread(rhythm: PersonRhythm, now: Date): PersonRhythm {
  const next = { ...rhythm, updatedAt: now.toISOString() }
  if (next.timeZoneBasis !== "stated" && (next.timeZoneSource === undefined || next.timeZoneSource === "activity")) {
    const guess = inferTimeZone(next)
    if (guess) Object.assign(next, { timeZone: guess, timeZoneBasis: "inferred", timeZoneSource: "activity" })
  }
  return next
}

/** They wrote at `at`; `timeZone` is the zone their device reported, when a sense gave one. */
export function noteActivity(current: PersonRhythm | null, friendId: string, at: Date, now: Date, timeZone?: string): PersonRhythm {
  const rhythm = current ?? blank(friendId, now)
  const day = Math.floor(at.getTime() / DAY_MS)
  const utcHourCounts = [...rhythm.utcHourCounts]
  utcHourCounts[at.getUTCHours()] += 1
  return reread(
    {
      ...rhythm,
      utcHourCounts,
      messages: rhythm.messages + 1,
      activeDays: rhythm.activeDays + (rhythm.lastDay === day ? 0 : 1),
      lastDay: Math.max(rhythm.lastDay ?? day, day),
      lastSeenAt: rhythm.lastSeenAt && rhythm.lastSeenAt > at.toISOString() ? rhythm.lastSeenAt : at.toISOString(),
      ...(timeZone ? { timeZone, timeZoneBasis: "stated" as const, timeZoneSource: "sense" as const } : {}),
    },
    now,
  )
}

/** Their zone stated outright, by the person or their device. */
export function restate(current: PersonRhythm | null, friendId: string, timeZone: string, now: Date, source: "person" | "sense" = "person"): PersonRhythm {
  return { ...(current ?? blank(friendId, now)), timeZone, timeZoneBasis: "stated", timeZoneSource: source, updatedAt: now.toISOString() }
}
