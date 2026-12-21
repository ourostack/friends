// Keeping a person's rhythm current: each message they write adds to their hour counts, and their time zone, active
// hours and quiet hours are read again from those counts. Stated values (a sense's zone, their own words) stay put.
import { emptyActivity, inferTimeZone, rhythmOf } from "./clock"
import type { HourSpan } from "./clock"
import type { PersonRhythm, RhythmSource } from "./types"

const DAY_MS = 24 * 60 * 60 * 1000

function blank(friendId: string, now: Date): PersonRhythm {
  return { schemaVersion: 1, friendId, ...emptyActivity(), updatedAt: now.toISOString() }
}

/** Whether a value may be re-read from activity: nobody stated it, and nobody but activity set it. */
function fromActivity(basis: "stated" | "inferred" | undefined, source: RhythmSource | undefined): boolean {
  return basis !== "stated" && (source === undefined || source === "activity")
}

/** Read the zone and rhythm again from the counts, leaving stated values as they are. */
function reread(rhythm: PersonRhythm, now: Date): PersonRhythm {
  const next = { ...rhythm, updatedAt: now.toISOString() }
  if (fromActivity(next.timeZoneBasis, next.timeZoneSource)) {
    const guess = inferTimeZone(next)
    if (guess) Object.assign(next, { timeZone: guess, timeZoneBasis: "inferred", timeZoneSource: "activity" })
  }
  const read = next.timeZone ? rhythmOf(next, next.timeZone, now) : null
  if (read) {
    next.activeHours = read.activeHours
    if (fromActivity(next.quietHoursBasis, next.quietHoursSource) && read.quietHours) {
      Object.assign(next, { quietHours: read.quietHours, quietHoursBasis: "inferred", quietHoursSource: "activity" })
    }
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

/** Stated outright, by the person or their device: their zone, or their quiet hours. */
export function restate(
  current: PersonRhythm | null,
  friendId: string,
  said: { timeZone?: string; quietHours?: HourSpan },
  now: Date,
  source: "person" | "sense" = "person",
): PersonRhythm {
  return reread(
    {
      ...(current ?? blank(friendId, now)),
      ...(said.timeZone ? { timeZone: said.timeZone, timeZoneBasis: "stated" as const, timeZoneSource: source } : {}),
      ...(said.quietHours ? { quietHours: said.quietHours, quietHoursBasis: "stated" as const, quietHoursSource: source } : {}),
    },
    now,
  )
}
