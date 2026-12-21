// Knowing people includes knowing their time: each person and room has a time zone and a daily rhythm (when they are
// usually up, their quiet hours, and whether they are likely asleep right now). A time zone is stated when a sense
// reports the phone's zone or the person says it, and otherwise inferred from when they write; an inference never
// overwrites a stated zone. The rhythm is computed from message times, never from a model, and the agent reads local
// times so it never does UTC math in its head.

/** Fewer messages, or fewer distinct days, than this and there is no rhythm to read yet. */
const MIN_MESSAGES = 12
const MIN_DAYS = 3
/** People are assumed to sleep around this local hour when a time zone has to be guessed from activity. */
const SLEEP_CENTER = 3
/** A quiet stretch must last this many hours to count as quiet hours. */
const MIN_QUIET_HOURS = 4

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
    return true
  } catch {
    return false
  }
}

export function localHour(at: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(at)) % 24
}

/** "4:02pm Sun" in their zone. */
export function localTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", weekday: "short", hour12: true }).formatToParts(at)
  const get = (type: string) => parts.find((part) => part.type === type)!.value
  return `${get("hour")}:${get("minute")}${get("dayPeriod").toLowerCase()} ${get("weekday")}`
}

/** Hours east of UTC that `timeZone` is at `at`, from the full local date so +14 and -10 differ (half-hour zones round down). */
export function offsetHours(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" }).formatToParts(at)
  const get = (type: string) => Number(parts.find((part) => part.type === type)!.value)
  const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24)
  const utc = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours())
  return Math.floor((local - utc) / 3_600_000)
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

export interface HourSpan {
  start: number
  end: number
}

export interface Rhythm {
  /** Local hours they usually write in, 0-23. */
  activeHours: number[]
  /** Their longest usual quiet stretch in local hours: start inclusive, end exclusive, wrapping midnight. */
  quietHours?: HourSpan
}

export function rhythmOf(activity: Activity, timeZone: string, now: Date): Rhythm | null {
  if (!enough(activity)) return null
  const offset = offsetHours(now, timeZone)
  const local = Array.from({ length: 24 }, (_, hour) => activity.utcHourCounts[(((hour - offset) % 24) + 24) % 24])
  const [start, length] = longestQuiet(local)
  return {
    activeHours: local.flatMap((count, hour) => (count > 0 ? [hour] : [])),
    ...(length >= MIN_QUIET_HOURS ? { quietHours: { start, end: (start + length) % 24 } } : {}),
  }
}

export function inHours(hour: number, span: HourSpan): boolean {
  return span.start < span.end ? hour >= span.start && hour < span.end : hour >= span.start || hour < span.end
}

/** "22-7" or "22:00-07:00" into a span; null when it isn't one. */
export function parseHourSpan(text: string): HourSpan | null {
  const match = /^\s*(\d{1,2})(?::00)?\s*-\s*(\d{1,2})(?::00)?\s*$/.exec(text)
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  return start < 24 && end < 24 && start !== end ? { start, end } : null
}

export type Wakefulness = "usually awake" | "usually quiet now" | "likely asleep" | "rhythm unknown"

export interface Clock {
  timeZone: string
  /** stated: a sense or the person said it; inferred: guessed from when they write. */
  basis: "stated" | "inferred"
  /** "4:02pm Sun" where they are. */
  localTime: string
  state: Wakefulness
  quietHours?: HourSpan
}

/** A clock for someone (or a room) whose time zone, and perhaps rhythm, is known. */
export function clockOf(input: {
  timeZone: string
  basis: "stated" | "inferred"
  activeHours?: number[]
  quietHours?: HourSpan
  now: Date
  isPerson: boolean
}): Clock {
  const hour = localHour(input.now, input.timeZone)
  let state: Wakefulness = "rhythm unknown"
  if (input.quietHours && inHours(hour, input.quietHours)) state = input.isPerson ? "likely asleep" : "usually quiet now"
  else if (input.activeHours?.includes(hour)) state = "usually awake"
  else if (input.activeHours) state = "usually quiet now"
  return {
    timeZone: input.timeZone,
    basis: input.basis,
    localTime: localTime(input.now, input.timeZone),
    state,
    ...(input.quietHours ? { quietHours: input.quietHours } : {}),
  }
}

/** "4:02pm Sun, usually awake" for the picture. */
export function describeClock(clock: Clock): string {
  return `${clock.localTime}${clock.basis === "inferred" ? " (time zone guessed from activity)" : ""}, ${clock.state}`
}
