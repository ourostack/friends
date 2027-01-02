// How impressions live like memories. friends owns this math; a model only ever proposes that something is new,
// confirms an impression or contradicts one, and these functions decide what that does to its strength.
//
// - Time fades an impression: strength halves every half-life since it was last confirmed.
// - Something a person said outright starts strong and fades slowly; an inference starts tentative and fades fast.
// - Each confirmation strengthens it and lengthens its half-life, so repeated things last.
// - An inference nobody has confirmed stays tentative, however often the model re-proposes it.
// - Contradiction weakens it: an inference sharply, a stated thing a little.
// - Anything with an end (validUntil) holds full strength for its span and has none outside it: a trip, a limit "until
//   Friday". A relation or a limit with no end holds until the person who said it lifts it. A shared location halves
//   every 12 hours; a whereabouts said with no end is a home base and fades like anything said outright.
// - A departure or a place in transit ("at the gate, flying out") is where someone is for an hour, whatever end it was
//   given; after that it is only last known, and it halves every 12 hours like a shared location.
import { dayIn } from "./clock"
import { isTransit } from "./kinds"
import type { Impression, ImpressionBasis, StrengthBand } from "./types"
import { AGENT } from "./types"

const DAY_MS = 24 * 60 * 60 * 1000

export const LIVING_MATH = Object.freeze({
  startStrength: Object.freeze({ stated: 0.9, inferred: 0.3 }),
  halfLifeDays: Object.freeze({ stated: 180, inferred: 21 }),
  /** A shared location or a place in transit goes stale fast. */
  passingHalfLifeDays: 0.5,
  /** From this long after it was said, someone in transit has likely moved on. */
  transitHours: 1,
  /** Each confirmation adds this share of the base half-life. */
  halfLifeGrowthPerConfirmation: 0.5,
  /** Confirmation closes this share of the gap to full strength. */
  confirmGain: Object.freeze({ stated: 0.5, inferred: 0.25 }),
  /** Contradiction multiplies strength by this. */
  contradictKeep: Object.freeze({ stated: 0.8, inferred: 0.4 }),
  strong: 0.7,
  likely: 0.4,
  /** Below this an impression has faded; dreaming lets it go. */
  faded: 0.05,
  /** How long something with a topic that held only for a while can still be asked for once it has run out. */
  pastDays: 90,
  /** How long a one-off follow-up stays after it was due, so one that came due while the agent was away is still seen. */
  overdueDays: 3,
  /** How long a follow-up with no date stays after it was last heard of. */
  undatedDays: 14,
  /** How long something that closed can still be looked up before dreaming lets it go. */
  closedDays: 30,
})

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

type Fading = Pick<Impression, "strength" | "basis" | "confirmations" | "lastConfirmedAt"> & Partial<Pick<Impression, "kind" | "text" | "source" | "validFrom" | "validUntil" | "dueAt">>

export function halfLifeDays(basis: ImpressionBasis, confirmations: number): number {
  return LIVING_MATH.halfLifeDays[basis] * (1 + LIVING_MATH.halfLifeGrowthPerConfirmation * confirmations)
}

/** How fast this impression fades: never, for a span or a standing relation or limit. */
function halfLifeOf(impression: Fading): number {
  if (impression.source === "shared_location" || isTransit(impression)) return LIVING_MATH.passingHalfLifeDays
  if (impression.validUntil || impression.kind === "relation" || impression.kind === "limit") return Infinity
  return halfLifeDays(impression.basis, impression.confirmations)
}

/** Whether `now` is inside the impression's span (always, when it has none). */
export function inSpan(impression: Partial<Pick<Impression, "validFrom" | "validUntil">>, now: Date): boolean {
  if (impression.validFrom && Date.parse(impression.validFrom) > now.getTime()) return false
  return !(impression.validUntil && Date.parse(impression.validUntil) <= now.getTime())
}

/** Whether the span is still to come: kept, never let go. */
export function upcoming(impression: Partial<Pick<Impression, "validFrom">>, now: Date): boolean {
  return impression.validFrom !== undefined && Date.parse(impression.validFrom) > now.getTime()
}

/** Whether this is a limit that holds now or will: anything but one whose span has ended. */
export function limitHolds(impression: Partial<Pick<Impression, "kind" | "validFrom" | "validUntil">>, now: Date): boolean {
  return impression.kind === "limit" && (inSpan(impression, now) || upcoming(impression, now))
}

/** Whether a limit had its time and is over. */
export function limitOver(impression: Pick<Impression, "kind" | "validFrom" | "validUntil">, now: Date): boolean {
  return impression.kind === "limit" && !limitHolds(impression, now)
}

/** Strength at `now`: the stored strength faded by the time since it was last confirmed; none outside its span. A span
 * that starts later is timed from its start, so news of next week's trip doesn't fade before the trip, and what is due
 * later from when it is due. */
export function strengthAt(impression: Fading, now: Date): number {
  if (isTransit(impression) ? upcoming(impression, now) : !inSpan(impression, now)) return 0
  return clamp01(impression.strength * 2 ** (-elapsedDays(impression, now) / halfLifeOf(impression)))
}

/** Whether this was a departure or a place in transit, said (or due to start) long enough ago that they have likely moved on. */
export function movedOn(impression: Fading, now: Date): boolean {
  return isTransit(impression) && elapsedDays(impression, now) * 24 >= LIVING_MATH.transitHours
}

function elapsedDays(impression: Fading, now: Date): number {
  const since = Math.max(...[impression.lastConfirmedAt, impression.validFrom, impression.dueAt].flatMap((at) => (at ? [Date.parse(at)] : [])))
  return Math.max(0, now.getTime() - since) / DAY_MS
}

type Repeating = { dueAt: string; everyDays: number }

/** Whether something is due on a day, whatever the time zone. A day is saved as midnight in full, so a time that falls on
 * midnight in UTC is saved by `dueTime` without its milliseconds. */
const dueAllDay = (dueAt: string): boolean => dueAt.endsWith("T00:00:00.000Z")
export const dueTime = (at: string): string => at.replace("T00:00:00.000Z", "T00:00:00Z")

/** Due by this time tomorrow. One with no time of day is due on its day in `zone`, where it is about. */
export const dueSoon = ({ dueAt }: { dueAt?: string }, now: Date, zone = "UTC"): boolean => {
  const tomorrow = new Date(now.getTime() + DAY_MS)
  return dueAt !== undefined && (dueAllDay(dueAt) ? dueAt.slice(0, 10) <= dayIn(tomorrow, zone) : Date.parse(dueAt) <= tomorrow.getTime())
}

/** The day something is due, where it is. */
export const dueDay = (dueAt: string, zone = "UTC"): string => (dueAllDay(dueAt) ? dueAt.slice(0, 10) : dayIn(new Date(dueAt), zone))

/** When a follow-up with no date stops being worth asking about: the end it was given, or too long unmentioned. */
const undatedEnd = (item: Pick<Impression, "lastConfirmedAt" | "validFrom" | "validUntil">): number => item.validUntil ? Date.parse(item.validUntil) : Math.max(Date.parse(item.lastConfirmedAt), item.validFrom ? Date.parse(item.validFrom) : 0) + LIVING_MATH.undatedDays * DAY_MS

/** Whether a follow-up's moment went by with nobody following up. A promise stays until it is kept or called off, and
 * one that repeats comes round again. */
export function lapsed(item: Pick<Impression, "kind" | "dueAt" | "everyDays" | "saidBy" | "doneAt" | "lastConfirmedAt" | "validFrom" | "validUntil">, now: Date): boolean {
  if (item.kind !== "follow_up" || item.doneAt || item.everyDays || item.saidBy === AGENT) return false
  if (!item.dueAt) return now.getTime() >= undatedEnd(item)
  // One due on a day is due until that day is over.
  return now.getTime() - Date.parse(item.dueAt) >= (LIVING_MATH.overdueDays + (dueAllDay(item.dueAt) ? 1 : 0)) * DAY_MS
}

/** When a follow-up or a limit stopped counting, if that was lately enough to still look up. */
export function closedLately(item: Impression, now: Date): string | undefined {
  const at = item.kind === "limit" ? item.validUntil : item.kind === "follow_up" ? (item.doneAt ?? (lapsed(item, now) ? (item.dueAt ?? new Date(undatedEnd(item)).toISOString()) : undefined)) : undefined
  const ago = at ? now.getTime() - Date.parse(at) : -1
  return ago >= 0 && ago < LIVING_MATH.closedDays * DAY_MS ? at : undefined
}

function timesOn({ dueAt, everyDays }: Repeating, times: number): string {
  const at = new Date(Date.parse(dueAt) + times * everyDays * DAY_MS).toISOString()
  return dueAllDay(dueAt) ? at : dueTime(at)
}

/** When something that repeats is due after being done at `done`, and the date that settled. One done early or late keeps to its days. */
export function nextTime(item: Repeating, done: Date, zone = "UTC"): { dueAt: string; lastDueAt: string } {
  const at = dueAllDay(item.dueAt) ? Date.parse(dayIn(done, zone)) : done.getTime()
  const times = Math.max(1, Math.floor((at - Date.parse(item.dueAt)) / (item.everyDays * DAY_MS)) + 1)
  return { dueAt: timesOn(item, times), lastDueAt: timesOn(item, times - 1) }
}

/** When something that repeats comes round, from today on: today's counts until the day is over. */
export function comingTime(item: Repeating, now: Date, zone = "UTC"): string {
  let times = Math.max(0, Math.floor((now.getTime() - Date.parse(item.dueAt)) / (item.everyDays * DAY_MS)) - 1)
  while (dueDay(timesOn(item, times), zone) < dayIn(now, zone)) times++
  return timesOn(item, times)
}

/** The time to show for a follow-up that repeats: one just missed stays a few days, as a one-off does, then the next. */
export function repeatTime(item: Repeating, now: Date, zone = "UTC"): string {
  const grace = Math.min(LIVING_MATH.overdueDays, item.everyDays - 1)
  return comingTime(item, new Date(now.getTime() - grace * DAY_MS), zone)
}

export function bandOf(strength: number): StrengthBand {
  if (strength >= LIVING_MATH.strong) return "strong"
  if (strength >= LIVING_MATH.likely) return "likely"
  if (strength >= LIVING_MATH.faded) return "faint"
  return "faded"
}

export function startStrength(basis: ImpressionBasis): number {
  return LIVING_MATH.startStrength[basis]
}

/** The impression after it is confirmed at `now` (by evidence of the given basis). Stated evidence turns an
 * inference into a stated impression. */
/** When it was last said. One from an older version doesn't say, so that goes by what it rests on. */
export const lastSaid = (impression: Impression): string => impression.saidAt ?? impression.evidence.map((e) => e.at).sort().at(-1) ?? impression.lastConfirmedAt

/** `said`: when they said it, if that isn't now. */
export function confirm<T extends Impression>(impression: T, by: ImpressionBasis, now: Date, said = now.toISOString()): T {
  const basis: ImpressionBasis = by === "stated" ? "stated" : impression.basis
  // A span still to come hasn't faded: confirm it from its stored strength.
  const current = upcoming(impression, now) ? impression.strength : strengthAt(impression, now)
  const confirmations = impression.confirmations + 1
  const strength = clamp01(current + (1 - current) * LIVING_MATH.confirmGain[by])
  return { ...impression, basis, confirmations, strength, lastConfirmedAt: now.toISOString(), saidAt: [lastSaid(impression), said].sort()[1] }
}

/** The impression after it is contradicted at `now`. Its clock keeps running from its last confirmation. */
export function contradict<T extends Impression>(impression: T, now: Date): T {
  const current = strengthAt(impression, now)
  const faded = current * LIVING_MATH.contradictKeep[impression.basis]
  // Store the strength back at the last-confirmed time, so strengthAt(now) reads the contradicted value.
  const stored = clamp01(faded * 2 ** (elapsedDays(impression, now) / halfLifeOf(impression)))
  return { ...impression, strength: stored, contradictions: (impression.contradictions ?? 0) + 1, lastContradictedAt: now.toISOString() }
}
