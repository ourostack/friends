// How two copies of one agent end up with the same memories when git syncs their files. Each record is one line of its
// file, and `friends/.gitattributes` has git keep both sides' lines (`merge=union`), so a merge can leave several
// versions of a record. These functions make one of them, the same one on every copy: what each side added is kept, and
// what either side forgot stays forgotten, because forgetting leaves a line of its own.
import { createHash } from "node:crypto"

import type { Impression, LivingState, Observation, PersonRhythm, RoomLog } from "./types"
import { DEFAULT_DREAM_EVERY_HOURS, EVIDENCE_LIMIT, ROOM_LOG_LIMIT } from "./types"

/** In place of something forgotten. `of` tells apart two messages that older versions gave the same id. */
export interface Forgotten {
  id: string
  forgotten: string
  of?: string
}

/** The last line of every file. It never changes, so what is added always goes before it. */
const END = '{"id":"end"}]'

/** One record a line, and a JSON array as a whole, also after git has kept both sides' lines. */
export function renderLines(records: readonly unknown[]): string {
  return ["[", ...records.map((record) => `${JSON.stringify(record)},`), END, ""].join("\n")
}

export function parseLines<T>(text: string): T[] {
  return text.split("\n").filter((line) => line !== "" && line !== "[" && line !== END).map((line) => JSON.parse(line.replace(/,$/, "")) as T)
}

export const shortHash = (text: string, length = 10) => createHash("sha256").update(text).digest("hex").slice(0, length)

const byText = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))
const merged = (...lists: (string[] | undefined)[]) => [...new Set(lists.flatMap((list) => list ?? []))]
const isForgotten = (line: object): line is Forgotten => "forgotten" in line

/** The ids forgotten in a file, without reading the rest of it. */
export const forgottenIds = (text: string) => parseLines<Forgotten>(text.split("\n").filter((line) => line.includes(',"forgotten":"')).join("\n")).map((line) => line.id)

/** The forgotten lines, once each, the earliest of any that differ. */
function forgottenLines(lines: readonly object[]): Forgotten[] {
  const gone = new Map<string, Forgotten>()
  for (const line of lines.filter(isForgotten)) {
    const key = `${line.id} ${line.of ?? ""}`
    const known = gone.get(key)
    if (!known || line.forgotten < known.forgotten) gone.set(key, line)
  }
  return [...gone.values()]
}

// Impressions.

export type ImpressionLine = Impression | Forgotten

const isLocationShare = (item: Impression) => item.source === "shared_location"
const lastTouched = (item: Impression) => [item.lastConfirmedAt, item.lastContradictedAt ?? ""].sort()[1]
const newestFirst = (a: Impression, b: Impression) => lastTouched(b).localeCompare(lastTouched(a)) || byText(a, b)

/** Two versions of an impression in the same words. A follow-up closed on either side is closed, and a limit is not
 * secret only when both sides say so. */
function joinVersions(a: Impression, b: Impression): Impression {
  if (JSON.stringify(a) === JSON.stringify(b)) return a
  const both = [a, b].sort(newestFirst)
  const [late, early] = both
  const closed = both.filter((item) => item.doneAt).sort((x, y) => x.doneAt!.localeCompare(y.doneAt!))[0]
  const evidence = new Map([...early.evidence, ...late.evidence].map((e) => [`${e.room}\u0000${e.observationId}`, e]))
  const joined: Impression = {
    ...late,
    confirmations: Math.max(a.confirmations, b.confirmations),
    formedAt: [a.formedAt, b.formedAt].sort()[0],
    evidence: [...evidence.values()].sort((x, y) => x.at.localeCompare(y.at)).slice(-EVIDENCE_LIMIT),
  }
  const contradictions = Math.max(a.contradictions ?? 0, b.contradictions ?? 0)
  if (contradictions > 0) joined.contradictions = contradictions
  if (closed) Object.assign(joined, { doneAt: closed.doneAt, ruledOutBy: closed.ruledOutBy })
  joined.secret = a.secret || b.secret || (a.secret === false && b.secret === false ? false : undefined)
  const was = merged(a.was, b.was)
  if (was.length > 0) joined.was = was
  return joined
}

const wording = (item: Impression) => shortHash(item.text, 8)

/** Whether `item` is an earlier wording of `other`. */
const reworded = (item: Impression, other: Impression) =>
  item.text !== other.text && (other.was ?? []).includes(wording(item)) && (!(item.was ?? []).includes(wording(other)) || newestFirst(other, item) < 0)

/** One of each impression. When both sides reworded one, both wordings stay, the older under an id of its own. */
export function joinImpressions(lines: readonly ImpressionLine[]): { impressions: Impression[]; forgotten: Forgotten[] } {
  const forgotten = forgottenLines(lines)
  const gone = new Set(forgotten.map((line) => line.id))
  const versions = new Map<string, Impression[]>()
  const add = (item: Impression) => {
    const known = versions.get(item.id) ?? []
    const same = known.findIndex((other) => other.text === item.text)
    versions.set(item.id, same < 0 ? [...known, item] : known.map((other, i) => (i === same ? joinVersions(other, item) : other)))
  }
  for (const line of lines) if (!isForgotten(line) && !gone.has(line.id)) add(line)
  const settle = (id: string) => {
    const all = versions.get(id)!
    const current = all.filter((item) => !all.some((other) => reworded(item, other)))
    // Reworded back and forth on three copies, each can seem older than another: then all of them stay.
    const [newest, ...others] = (current.length > 0 ? current : all).sort(newestFirst)
    versions.set(id, [others.length > 0 ? { ...newest, was: merged(newest.was, others.map(wording)) } : newest])
    for (const other of others) {
      const own = `${id}-${wording(other)}`
      if (gone.has(own)) continue
      add({ ...other, id: own })
      settle(own)
    }
  }
  for (const id of [...versions.keys()]) settle(id)
  const impressions = [...versions.values()].flat()
  // Only the latest place someone shared is kept.
  const share = impressions.filter(isLocationShare).sort(newestFirst)[0]
  return { impressions: impressions.filter((item) => !isLocationShare(item) || item === share), forgotten }
}

/** The lines to keep after a change: an impression that went is marked forgotten, unless a newer place replaced it, and
 * one in new words remembers which words it replaced. */
export function changedImpressions(before: readonly Impression[], after: readonly Impression[], forgotten: readonly Forgotten[], now: string): ImpressionLine[] {
  const known = new Map(before.map((item) => [item.id, item]))
  const next = after.map((item) => {
    const old = known.get(item.id)
    if (!old) return item
    const was = merged(old.was, old.text === item.text ? [] : [wording(old)])
    return was.length > 0 ? { ...item, was } : item
  })
  const kept = new Set(after.map((item) => item.id))
  const replaced = after.some(isLocationShare)
  const gone = before.filter((item) => !kept.has(item.id) && !(replaced && isLocationShare(item)))
  return [...next, ...forgotten, ...gone.map((item) => ({ id: item.id, forgotten: now }))]
}

// Rooms.

type RoomHead = Omit<RoomLog, "observations" | "id"> & { room: string; timeZoneAt?: string }
export type RoomLine = RoomHead | Observation | Forgotten | typeof SPACER

/** Between a room's own line and its observations, so git can tell a change to one from a change to the other. */
const SPACER = { observations: "oldest first" } as const

export interface StoredRoom {
  room: RoomLog
  timeZoneAt?: string
  forgotten: Forgotten[]
}

/** Older versions numbered a room's observations, so two copies could give one id to different messages. */
const isNumbered = (id: string) => /^o\d+$/.test(id)
const oneOf = (o: Observation) => shortHash(`${o.from} ${o.at}`)

/** The earlier of two times, where none means never. */
const earlier = (a?: string, b?: string) => (a && b ? [a, b].sort()[0] : undefined)

/** Two versions of a room's own line. What only one side has read is read again, rather than never. */
function joinHeads(a: RoomHead, b: RoomHead): RoomHead {
  const [first, second] = [a, b].sort((x, y) => (y.timeZoneAt ?? "").localeCompare(x.timeZoneAt ?? "") || byText(x, y))
  return {
    ...second,
    ...first,
    createdAt: [a.createdAt, b.createdAt].sort()[0],
    lastReflectedAt: earlier(a.lastReflectedAt, b.lastReflectedAt),
    briefedUntil: earlier(a.briefedUntil, b.briefedUntil),
  }
}

export function joinRoom(lines: readonly RoomLine[]): StoredRoom | null {
  const heads = lines.filter((line): line is RoomHead => "room" in line)
  if (heads.length === 0) return null
  const { room: id, timeZoneAt, ...head } = heads.reduce(joinHeads)
  const forgotten = forgottenLines(lines)
  const gone = new Set(forgotten.map((line) => `${line.id} ${line.of ?? ""}`))
  const observations = new Map<string, Observation>()
  const add = (o: Observation) => {
    const known = observations.get(o.id)
    if (!known) observations.set(o.id, o)
    else if (isNumbered(o.id) && oneOf(o) !== oneOf(known)) {
      const [first, second] = [known, o].sort((x, y) => x.at.localeCompare(y.at) || byText(x, y))
      observations.set(o.id, first)
      add({ ...second, id: `${o.id}-${oneOf(second)}` })
    } else observations.set(o.id, [known, o].sort((x, y) => x.at.localeCompare(y.at) || byText(x, y))[0])
  }
  for (const line of lines) {
    if ("from" in line && !gone.has(`${line.id} ${oneOf(line)}`)) add(line)
  }
  const kept = [...observations.values()].filter((o) => !gone.has(`${o.id} `))
  return { room: { id, ...head, observations: newestObservations(kept) }, ...(timeZoneAt ? { timeZoneAt } : {}), forgotten }
}

const newestObservations = (all: readonly Observation[]) => [...all].sort((a, b) => a.at.localeCompare(b.at)).slice(-ROOM_LOG_LIMIT)

export function roomLines({ room: { id, observations, ...head }, timeZoneAt, forgotten }: StoredRoom): RoomLine[] {
  return [{ room: id, ...head, ...(timeZoneAt ? { timeZoneAt } : {}) }, SPACER, ...newestObservations(observations), ...forgotten]
}

/** A room after a change. A log that got shorter had something forgotten; one that only moved on let its oldest go. */
export function changedRoom(before: StoredRoom | null, room: RoomLog, now: string): StoredRoom {
  const { room: old, timeZoneAt, forgotten } = before ?? { room: undefined, timeZoneAt: undefined, forgotten: [] }
  const kept = new Set(room.observations.map((o) => o.id))
  const gone = old && room.observations.length < old.observations.length ? old.observations.filter((o) => !kept.has(o.id)) : []
  const at = room.timeZone === old?.timeZone ? timeZoneAt : now
  return {
    room,
    ...(at ? { timeZoneAt: at } : {}),
    forgotten: [...forgotten, ...gone.map((o) => ({ id: o.id, forgotten: now, ...(isNumbered(o.id) ? { of: oneOf(o) } : {}) }))],
  }
}

// Rhythms: each copy counts the messages it saw on a line of its own, and the counts add up.

export interface CopyCount extends Pick<PersonRhythm, "utcHourCounts" | "messages" | "activeDays" | "lastDay" | "lastSeenAt"> {
  copy: string
  /** When this copy began this count: one begun before they were forgotten goes. */
  since: string
}
export type CountLine = CopyCount | { forgotten: string }

const later = <T extends string | number>(a?: T, b?: T): T | undefined => (a === undefined || (b !== undefined && b > a) ? b : a)

function combine(a: CopyCount, b: CopyCount, how: (x: number, y: number) => number): CopyCount {
  const lastDay = later(a.lastDay, b.lastDay)
  const lastSeenAt = later(a.lastSeenAt, b.lastSeenAt)
  return {
    copy: a.copy,
    since: a.since,
    utcHourCounts: a.utcHourCounts.map((n, hour) => how(n, b.utcHourCounts[hour])),
    messages: how(a.messages, b.messages),
    activeDays: how(a.activeDays, b.activeDays),
    ...(lastDay === undefined ? {} : { lastDay }),
    ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
  }
}

/** Two versions of one copy's line: a count only grows, so the larger is the newer. */
export function joinCounts(lines: readonly CountLine[]): { counts: CopyCount[]; forgotten?: string } {
  const forgotten = lines.flatMap((line) => ("forgotten" in line ? [line.forgotten] : [])).sort().at(-1)
  const counts = new Map<string, CopyCount>()
  for (const line of lines) {
    if ("forgotten" in line || (forgotten !== undefined && line.since <= forgotten)) continue
    const known = counts.get(line.copy)
    counts.set(line.copy, !known || known.since < line.since ? line : known.since > line.since ? known : combine(known, line, Math.max))
  }
  return { counts: [...counts.values()], ...(forgotten ? { forgotten } : {}) }
}

export const blankCount = (copy: string, since: string): CopyCount => ({ copy, since, utcHourCounts: new Array<number>(24).fill(0), messages: 0, activeDays: 0 })

export function totalCount(counts: readonly CopyCount[]): Omit<CopyCount, "copy" | "since"> {
  const { copy: _copy, since: _since, ...total } = counts.reduce((a, b) => combine(a, b, (x, y) => x + y), blankCount("", ""))
  return total
}

/** This copy's count with what a change added to the total. */
export function addedTo(own: CopyCount, before: Omit<CopyCount, "copy" | "since">, after: Omit<CopyCount, "copy" | "since">): CopyCount {
  const added = { ...own, ...after, utcHourCounts: after.utcHourCounts.map((n, hour) => n - before.utcHourCounts[hour]), messages: after.messages - before.messages, activeDays: after.activeDays - before.activeDays }
  return combine(own, added, (x, y) => x + y)
}

// The dream rhythm.

export type StateLine = { dreamEveryHours: number; setAt: string } | { lastDreamAt: string }

/** The rhythm set last, and the latest dream. */
export function joinState(lines: readonly StateLine[]): { every?: Extract<StateLine, { setAt: string }>; state: LivingState } {
  const every = lines.filter((line) => "setAt" in line).sort((a, b) => b.setAt.localeCompare(a.setAt) || a.dreamEveryHours - b.dreamEveryHours)[0]
  const lastDreamAt = lines.flatMap((line) => ("lastDreamAt" in line ? [line.lastDreamAt] : [])).sort().at(-1)
  return { ...(every ? { every } : {}), state: { dreamEveryHours: every?.dreamEveryHours ?? DEFAULT_DREAM_EVERY_HOURS, ...(lastDreamAt ? { lastDreamAt } : {}) } }
}
