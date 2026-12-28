// Knowing people includes knowing their time: each person and room has a time zone. It is stated when a sense
// reports the phone's zone or the person says it, and otherwise inferred from when they write; an inference never
// overwrites a stated zone. The agent reads local times so it never does UTC math in its head. Whether someone is asleep is
// not guessed here: a message goes when it is ready, and their phone keeps their nights quiet.

/** Fewer messages, or fewer distinct days, than this and there is no time zone to guess yet. */
const MIN_MESSAGES = 12
const MIN_DAYS = 3
/** People are assumed to sleep around this local hour when a time zone has to be guessed from activity. */
const SLEEP_CENTER = 3
/** A quiet stretch must last this many hours to place a night in. */
const MIN_QUIET_HOURS = 4

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** "4:02pm Sun" in their zone. */
export function localTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", weekday: "short", hour12: true }).formatToParts(at)
  const get = (type: string) => parts.find((part) => part.type === type)!.value
  return `${get("hour")}:${get("minute")}${get("dayPeriod").toLowerCase()} ${get("weekday")}`
}

/** The day it is somewhere: "2026-12-20". */
export function dayIn(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at)
}

/** When a day ("2026-12-20") is over somewhere. */
export function endOfDay(day: string, timeZone: string): string {
  const midnight = Date.parse(day) + 86_400_000
  const ahead = (at: number) => {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(at))
    const get = (type: string) => Number(parts.find((part) => part.type === type)!.value)
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - at
  }
  // The clocks can change between the two.
  return new Date(midnight - ahead(midnight - ahead(midnight))).toISOString()
}

/** The longest run of hours (wrapping past midnight) with no activity: [start, length]. */
function longestQuiet(histogram: readonly number[]): [number, number] {
  let best: [number, number] = [0, 0]
  for (let start = 0; start < 24; start += 1) {
    if (histogram[start] > 0 || histogram[(start + 23) % 24] === 0) continue
    let length = 0
    while (histogram[(start + length) % 24] === 0) length += 1
    if (length > best[1]) best = [start, length]
  }
  return best
}

/** How much someone has written, by UTC hour. Kept as running counts, so each observation is cheap. */
export interface Activity {
  utcHourCounts: number[]
  messages: number
  activeDays: number
}

export function emptyActivity(): Activity {
  return { utcHourCounts: new Array<number>(24).fill(0), messages: 0, activeDays: 0 }
}

function enough(activity: Activity): boolean {
  return activity.messages >= MIN_MESSAGES && activity.activeDays >= MIN_DAYS
}

/** A time zone guessed from activity alone, as a fixed offset (`Etc/GMT+5` is UTC-5), or null with too little to go on. */
export function inferTimeZone(activity: Activity): string | null {
  if (!enough(activity)) return null
  const [start, length] = longestQuiet(activity.utcHourCounts)
  if (length < MIN_QUIET_HOURS) return null
  const raw = Math.round(SLEEP_CENTER - (start + length / 2))
  const offset = ((((raw + 12) % 24) + 24) % 24) - 12
  return offset === 0 ? "Etc/UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`
}

export interface Clock {
  timeZone: string
  /** stated: a sense or the person said it; inferred: guessed from when they write. */
  basis: "stated" | "inferred"
  /** "4:02pm Sun" where they are. */
  localTime: string
}

/** A clock for someone (or a room) whose time zone is known. */
export function clockOf(input: { timeZone: string; basis: "stated" | "inferred"; now: Date }): Clock {
  return { timeZone: input.timeZone, basis: input.basis, localTime: localTime(input.now, input.timeZone) }
}

/** "4:02pm Sun" for the picture. */
export function describeClock(clock: Clock): string {
  return `${clock.localTime}${clock.basis === "inferred" ? " (time zone guessed from activity)" : ""}`
}
