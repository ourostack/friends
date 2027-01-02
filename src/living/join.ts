// How two copies of one agent end up with the same memories when git syncs their files. Each record is one line of its
// file, and `friends/.gitattributes` has git keep both sides' lines (`merge=union`), so a merge can leave several
// versions of a record, and bring back a line one side took out. These functions make one of each, the same one on
// every copy: what each side added is kept, and what either side forgot stays forgotten, because forgetting leaves a
// line of its own.
import { createHash } from "node:crypto"

import type { Evidence, Impression, LivingState, Observation, PersonRhythm, RoomLog, Subject } from "./types"
import { lastSaid } from "./math"
import { DEFAULT_DREAM_EVERY_HOURS, EVIDENCE_LIMIT, ROOM_LOG_LIMIT } from "./types"
import { toldAt } from "./unread"

/** The last line of every file. It never changes, so what is added always goes before it. */
const END = '{"id":"end"}]'

/** One record a line, and a JSON array as a whole, also after git has kept both sides' lines. */
export function renderLines(records: readonly unknown[]): string {
  return ["[", ...records.map((record) => `${JSON.stringify(record)},`), END, ""].join("\n")
}

export function parseLines<T>(text: string): T[] {
  return text.split(/\r?\n/).filter((line) => line !== "" && line !== "[" && line !== END).map((line) => JSON.parse(line.replace(/,$/, "")) as T)
}

export const shortHash = (text: string, length = 10) => createHash("sha256").update(text).digest("hex").slice(0, length)

/** Plain order, the same in every locale. */
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byText = (a: unknown, b: unknown) => order(JSON.stringify(a), JSON.stringify(b))
const later = <T extends string | number>(a?: T, b?: T): T | undefined => (a === undefined || (b !== undefined && b > a) ? b : a)
/** The earlier of two times, where none means never. */
const earlier = (a?: string, b?: string) => (a && b ? (a < b ? a : b) : undefined)
const union = (...lists: (readonly string[])[]) => [...new Set(lists.flat())]
/** Per key, the later time. */
const latestOf = (a: Record<string, string> = {}, b: Record<string, string> = {}) =>
  Object.fromEntries(Object.keys({ ...a, ...b }).sort().map((key) => [key, later(a[key], b[key])!]))

// Everything about someone, or a room.

/** Everything about a person or a room up to a time was forgotten, so what another copy had heard by then goes too.
 * `keepsLimits`: a person asked, so other setters' person limits and room limits unseen on that copy stay. */
export interface Wiped {
  id: string
  forgotten: string
  keepsLimits?: true
}

export const subjectKey = (subject: Subject) => ("person" in subject ? `person:${subject.person}` : `room:${subject.room}`)

export function joinWiped(lines: readonly Wiped[]): Wiped[] {
  const latest = new Map<string, Wiped>()
  for (const line of lines) {
    const key = `${line.id} ${line.keepsLimits}`
    if (line.forgotten > (latest.get(key)?.forgotten ?? "")) latest.set(key, line)
  }
  return [...latest.values()]
}

/** Those a record doesn't already know of. */
const newTo = (record: { since?: string }, wiped: readonly Wiped[]) => wiped.filter((line) => line.forgotten > (record.since ?? ""))

const lastWiped = (wiped: readonly Wiped[]) => wiped.map((line) => line.forgotten).reduce(later, undefined as string | undefined)

// Impressions.

/** In place of an impression someone had forgotten: the versions of it that go. */
interface ForgottenImpression {
  id: string
  forgotten: string
  versions: string[]
  /** What a dream had merged into it, which goes too. */
  from?: string[]
  of?: string
  /** For a location share, when it was shared: earlier ones go too, since only the latest is ever kept. */
  shared?: string
}

/** In place of one a dream let go, last touched at `letGo`. One the other copy touched later stays, but not the words it
 * had replaced (`past`): those were corrected, or someone said at `over` that they were over. */
interface LetGoImpression {
  id: string
  letGo: string
  versions: string[]
  past?: string[]
  /** What a dream had merged into it. */
  from?: string[]
  over?: string
  /** When a dream merged it with others: all it merged. */
  into?: string[]
  of?: string
}

export type ImpressionLine = Impression | ForgottenImpression | LetGoImpression
type GoneLine = ForgottenImpression | LetGoImpression

const isImpression = (line: ImpressionLine): line is Impression => "text" in line
const isShare = (item: Impression) => item.source === "shared_location"
export const rootOf = (line: { id: string; of?: string }) => line.of ?? line.id
const lastTouched = (item: Impression) => later(item.lastConfirmedAt, item.lastContradictedAt)!
const newestFirst = (a: Impression, b: Impression) => order(lastTouched(b), lastTouched(a)) || byText(a, b)

/** The first evidence, which says what it came from, and the latest. */
export function latest(evidence: Evidence[]): Evidence[] {
  return evidence.length > EVIDENCE_LIMIT ? [evidence[0], ...evidence.slice(1 - EVIDENCE_LIMIT)] : evidence
}

/** When someone said that what this rested on is over, if they did. Before `over`, only its evidence told. */
/** When someone said it was over, if they did. */
const overSince = (item: Impression) => item.over ?? (item.kind !== "limit" && item.evidence.some((e) => e.at === item.validUntil) ? item.validUntil : undefined)

/** What an impression says, apart from how sure it is and why. A change to any of it makes a new version. */
const said = ({ about, kind, text, dueAt, saidBy, validFrom, validUntil, validFromDay, validUntilDay, endsWhen, source, place, with: other, everyDays }: Impression) =>
  // Only when set, so what was saved before it existed keeps its version.
  JSON.stringify([about, kind, text, dueAt, saidBy, validFrom, validUntil, source, place, other, ...(everyDays ? [everyDays] : []), ...(validFromDay || validUntilDay ? [validFromDay, validUntilDay] : []), ...(endsWhen ? [{ endsWhen }] : [])])

/** Whether `after` is `before` on another date, with nothing said about it since `before` was called off. */
const onlyMoved = (before: Impression, after: Impression) =>
  said({ ...before, dueAt: undefined }) === said({ ...after, dueAt: undefined }) && lastSaid(after) <= before.doneAt!

/** Names a version, the same on every copy. What it replaced is part of it, so going back to old words is new. */
export const versionOf = (item: Impression): string => shortHash(`${said(item)} ${(item.past ?? []).join()}`, 8)

/** A competing wording can go before the first sync, so it never got an id of its own. Restating
 * from the same evidence puts every retired version in past, even when two were concurrent. Only
 * a single retired version can safely be recognised as the current wording or its predecessor. */
export function hadOtherWording(item: Impression, gone: readonly GoneLine[]): boolean {
  const retired = new Set<string>()
  for (const line of gone) {
    if (line.of === item.id) return true
    if (line.id === item.id && "letGo" in line) for (const version of line.versions) retired.add(version)
  }
  const [only] = retired
  return retired.size > 1 || (only !== undefined && only !== versionOf(item) && !item.past?.includes(only))
}

/** Names a version of one impression among all of them. */
const keyOf = (item: Impression) => `${rootOf(item)} ${versionOf(item)}`
const pastOf = (item: Impression) => (item.past ?? []).map((version) => `${rootOf(item)} ${version}`)
const firstClosed = (a: Impression, b: Impression) => order(a.doneAt!, b.doneAt!) || byText(a, b)
/** When a follow-up was first closed, and why when it wasn't done. A limit that ruled out any of these still keeps it from
 * being written again. */
const closingOf = (closed: readonly Impression[]) => {
  const [first] = [...closed].sort(firstClosed)
  return { doneAt: first.doneAt, ruledOutBy: first.ruledOutBy ?? closed.flatMap((item) => item.ruledOutBy ?? []).sort()[0], overtakenBy: first.overtakenBy }
}
/** After any time. */
const FOREVER = "~"

/** One version as two copies have it. A follow-up closed on either is closed. A limit isn't secret only when every copy
 * says so, one of them with all of the evidence in view. */
function joinCopies(all: readonly Impression[]): Impression {
  if (all.length === 1) return all[0]
  const sorted = [...all].sort(newestFirst)
  const key = (e: Impression["evidence"][number]) => `${e.room}\u0000${e.observationId}`
  const evidence = new Map([...sorted].reverse().flatMap((item) => item.evidence.map((e) => [key(e), e])))
  const joined: Impression = {
    ...sorted[0],
    basis: sorted.some((item) => item.basis === "stated") ? "stated" : "inferred",
    confirmations: Math.max(...sorted.map((item) => item.confirmations)),
    formedAt: sorted.map((item) => item.formedAt).sort()[0],
    evidence: latest([...evidence.values()].sort((a, b) => order(a.at, b.at) || byText(a, b))),
  }
  const over = sorted.map((item) => item.over).reduce(later, undefined)
  if (over) joined.over = over
  joined.saidAt = sorted.map(lastSaid).sort().at(-1)
  const contradictions = Math.max(...sorted.map((item) => item.contradictions ?? 0))
  if (contradictions > 0) joined.contradictions = contradictions
  const closed = sorted.filter((item) => item.doneAt)
  if (closed.length > 0) Object.assign(joined, closingOf(closed))
  const harmless = sorted.every((item) => item.secret === false) && sorted.some((item) => new Set(item.evidence.map(key)).size === evidence.size)
  const since = sorted.map((item) => item.since).reduce(later, undefined)
  if (since) joined.since = since
  const topic = sorted.find((item) => item.topic)?.topic
  if (topic) joined.topic = topic
  joined.secret = sorted.some((item) => item.secret) || (harmless ? false : undefined)
  // Set apart from another wording on either copy, it keeps that id.
  const apart = sorted.filter((item) => item.of).sort((a, b) => order(a.id, b.id))[0]
  if (apart) Object.assign(joined, { id: apart.id, of: apart.of })
  return joined
}

/** The lines left by what went, one for each id. */
function goneLines(lines: readonly GoneLine[]): GoneLine[] {
  const gone = new Map<string, GoneLine>()
  for (const line of lines) {
    const key = JSON.stringify("letGo" in line ? [line.id, line.over, line.into, line.from] : line.id)
    const known = gone.get(key)
    if (!known) { gone.set(key, line); continue }
    const versions = union(known.versions, line.versions).sort()
    if ("letGo" in line) {
      const { letGo, past: before = [] } = known as LetGoImpression
      const past = union(before, line.past ?? []).sort()
      gone.set(key, { ...line, letGo: later(letGo, line.letGo)!, versions, ...(past.length > 0 ? { past } : {}) })
    }
    else {
      const { forgotten, shared, from: before = [] } = known as ForgottenImpression
      const from = union(before, line.from ?? []).sort()
      const latest = later(shared, line.shared)
      gone.set(key, { ...line, forgotten: earlier(forgotten, line.forgotten)!, versions, ...(from.length > 0 ? { from } : {}), ...(latest ? { shared: latest } : {}) })
    }
  }
  return [...gone.values()]
}

/** An impression once everything about someone is forgotten: gone if it rests on what came before. One they said again
 * since stays, without what it rested on before. */
function afterWiping(item: Impression, wiped: readonly Wiped[]): Impression | null {
  let left = item
  for (const { id, forgotten, keepsLimits } of newTo(item, wiped)) {
    const theirs = subjectKey(item.about) === id || (item.with !== undefined && `person:${item.with}` === id)
    if (theirs && keepsLimits && item.kind === "limit" && ("room" in item.about || (item.saidBy && `person:${item.saidBy}` !== id))) continue
    if (theirs) {
      if (lastSaid(item) <= forgotten || (item.formedAt <= forgotten && item.basis !== "stated")) return null
    }
    const evidence = left.evidence.filter((e) => e.at > forgotten || (!theirs && `room:${e.room}` !== id))
    if (evidence.length < left.evidence.length) left = { ...left, evidence }
  }
  return left
}

/** One of each impression. When both sides changed what one says, both stay, one of them under an id of its own. So does
 * a version that whoever forgot the impression hadn't seen, such as a limit set in new words. */
export function joinImpressions(lines: readonly ImpressionLine[], wiped: readonly Wiped[] = []): { impressions: Impression[]; gone: GoneLine[] } {
  const left = goneLines(lines.filter((line): line is GoneLine => !isImpression(line)))
  const forgotten = left.filter((line) => "forgotten" in line)
  const unwanted = new Set<string>(forgotten.flatMap((line) => [...line.versions.map((version) => `${rootOf(line)} ${version}`), ...(line.from ?? [])]))
  // What a dream let go into words that went is no longer in them, so it isn't let go.
  const gone = left.filter((line) => !("letGo" in line && line.into?.some((version) => unwanted.has(version))))
  const written = lines.filter(isImpression)
  const all = written.filter((item) => {
    // A dream's own words for what was forgotten go with it, and what else it put in them is as it was. So does what was
    // only marked as over. Words someone chose since then stay.
    const from = [...(item.from ?? []), ...(overSince(item) ? pastOf(item).slice(-1) : [])]
    return !from.some((version) => unwanted.has(version))
  })
  const dreamt = gone.filter((line): line is LetGoImpression => "letGo" in line)
  // Until when each version was replaced: one that was only over stays when it was said again after that.
  const replaced = new Map<string, string>()
  // What a dream merged is over when that is, and what it made of several is over when they all are.
  const over = new Map<string, string>()
  for (const { root, past = [], from = [], until } of [
    ...written.map((item) => ({ root: rootOf(item), past: item.past, from: item.from, until: overSince(item) })),
    ...dreamt.map((line) => ({ root: rootOf(line), past: line.past, from: line.from, until: line.over })),
  ]) if (until) for (const version of [...past.map((v) => `${root} ${v}`), ...from]) over.set(version, later(over.get(version), until)!)
  for (const [version, until = FOREVER] of [...all.flatMap((item) => pastOf(item).map((v) => [v, overSince(item)] as const)), ...dreamt.flatMap((line) => (line.past ?? []).map((v) => [`${rootOf(line)} ${v}`, line.over] as const))])
    replaced.set(version, later(replaced.get(version), until)!)
  for (const [version, until] of over) replaced.set(version, later(replaced.get(version), until)!)
  const isOver = (item: Impression) => {
    const until = (item.from ?? []).map((version) => over.get(version) ?? FOREVER).sort().at(-1)
    return until !== undefined && until !== FOREVER && !overSince(item) && lastSaid(item) <= until
  }
  // Closing a follow-up closes what it was made of, and what another copy's dream made of only closed ones.
  const closed = new Map<string, Impression>()
  for (const item of written.filter(({ doneAt, kind }) => doneAt && kind === "follow_up").sort(firstClosed).reverse()) for (const version of [keyOf(item), ...(item.from ?? [])]) closed.set(version, item)
  const closing = (item: Impression) => {
    const by = item.kind === "follow_up" && !item.doneAt ? (item.from ?? [keyOf(item)]).map((version) => closed.get(version)) : []
    if (by.length > 0 && by.every((other) => other !== undefined)) return closingOf(by)
    // Doing one that repeats only moves its date, so one called off before then on another copy stays called off.
    const off = item.kind === "follow_up" && !item.doneAt ? pastOf(item).map((version) => closed.get(version)).find((other) => other && (other.overtakenBy || other.ruledOutBy) && onlyMoved(other, item)) : undefined
    return off ? closingOf([off]) : {}
  }
  const letGo = new Map<string, string>()
  for (const line of dreamt) for (const version of line.versions) letGo.set(`${rootOf(line)} ${version}`, later(letGo.get(`${rootOf(line)} ${version}`), line.letGo)!)
  const lastForgottenShare = forgotten.map((line) => line.shared).reduce(later, undefined)

  const versions = new Map<string, Impression[]>()
  for (const item of all) {
    const key = keyOf(item)
    if (unwanted.has(key) || lastTouched(item) <= (letGo.get(key) ?? "")) continue
    if (isShare(item) && lastForgottenShare !== undefined && item.lastConfirmedAt <= lastForgottenShare) continue
    versions.set(key, [...(versions.get(key) ?? []), { ...item, ...closing(item) }])
  }
  const joined = [...versions.values()].map(joinCopies)
    .filter((item) => lastSaid(item) > (replaced.get(keyOf(item)) ?? "") && !isOver(item))
    .flatMap((item) => afterWiping(item, wiped) ?? [])
  // Only the latest place someone shared is kept.
  const share = joined.filter(isShare).sort(newestFirst)[0]
  const kept = joined.filter((item) => !isShare(item) || item === share)

  const taken = new Set(forgotten.map((line) => line.id))
  const named = new Map<Impression, Impression>()
  for (const item of [...kept].sort(newestFirst)) {
    const own = { ...item }
    for (let n = 1; taken.has(own.id); n++) Object.assign(own, { id: `${rootOf(item)}-${versionOf(item)}${n > 1 ? `-${n}` : ""}`, of: rootOf(item) })
    taken.add(own.id)
    named.set(item, own)
  }
  return { impressions: kept.map((item) => named.get(item)!), gone }
}

/** The lines to keep after a change, on a copy that knows of `wiped`: one that says something else now remembers the versions it replaced, and one that
 * went leaves a line in its place, unless a newer location share replaced it. */
export function changedImpressions(before: readonly Impression[], after: readonly Impression[], gone: readonly GoneLine[], now: string, letGo: boolean, wiped: readonly Wiped[] = []): ImpressionLine[] {
  const known = new Map(before.map((item) => [item.id, item]))
  const kept = new Set(after.map((item) => item.id))
  const replaced = after.some(isShare)
  const leaving = before.filter((item) => !kept.has(item.id) && !(replaced && isShare(item)))
  const next = after.map((item) => {
    const old = known.get(item.id)
    // A dream merged the others into this one. As a new version it stays, whatever another copy's dream made of them.
    const merges = letGo && leaving.length > 0 && old !== undefined && JSON.stringify(old) !== JSON.stringify(item)
    const from = union(old?.from ?? [], merges ? [old, ...leaving].flatMap((other) => [keyOf(other), ...(other.from ?? [])]) : [])
    // Taken up again after it went, it is a new version.
    const past = old ? [...(old.past ?? []), ...(merges || changedSaying(old, item) ? [versionOf(old)] : [])] : union(...gone.filter((line) => line.id === item.id).map((line) => [...("letGo" in line ? (line.past ?? []) : []), ...line.versions]))
    const { past: _past, of: _of, from: _from, ...rest } = item
    const own: Impression = { ...rest, ...(past.length > 0 ? { past } : {}), ...(from.length > 0 ? { from } : {}), ...(old?.of ? { of: old.of } : {}) }
    return afterWiping(own, wiped) === own ? own : { ...own, since: lastWiped(wiped) }
  })
  // What a dream merged, when it did.
  const into = next.flatMap((item) => (letGo && leaving.length > 0 && item.from?.includes(keyOf(leaving[0])) ? item.from : [])).sort()
  const went = leaving.map((item): GoneLine => {
    const own = versionOf(item)
    const line = { id: item.id, versions: [...(item.past ?? []), own], ...(item.of ? { of: item.of } : {}) }
    // A follow-up that was closed is over, whatever else is heard about it.
    return letGo && !item.doneAt ? { ...line, versions: [own], letGo: lastTouched(item), ...(item.past ? { past: item.past } : {}), ...(overSince(item) ? { over: overSince(item), ...(item.from ? { from: item.from } : {}) } : {}), ...(into.length > 0 ? { into } : {}) } : { ...line, forgotten: now, ...(item.from ? { from: item.from } : {}), ...(isShare(item) ? { shared: item.lastConfirmedAt } : {}) }
  })
  return [...next, ...goneLines([...gone, ...went])]
}

/** Whether a limit is secret is part of what it says once someone said which. */
const changedSaying = (old: Impression, item: Impression) => said(old) !== said(item) || (old.secret !== undefined && item.secret !== undefined && old.secret !== item.secret)

// Rooms.

type RoomHead = Omit<RoomLog, "observations" | "id"> & { room: string; timeZoneAt?: string }
interface ForgottenObservation {
  id: string
  forgotten: string
}
export type RoomLine = RoomHead | Observation | ForgottenObservation | typeof SPACER

/** Between a room's own line and its observations, so git can tell a change to one from a change to the other. */
const SPACER = { observations: "oldest first" } as const

export interface StoredRoom {
  room: RoomLog
  timeZoneAt?: string
  forgotten: ForgottenObservation[]
}

/** Two versions of a room's own line. */
function joinHeads(a: RoomHead, b: RoomHead): RoomHead {
  const [first, second] = [a, b].sort((x, y) => order(y.timeZoneAt ?? "", x.timeZoneAt ?? "") || byText(x, y))
  const [brief] = [a, b].sort((x, y) => order(x.briefedUntil ?? "", y.briefedUntil ?? "") || byText(x, y))
  const [roster] = [a, b].filter((head) => head.roster).sort((x, y) => order(y.roster!.updatedAt, x.roster!.updatedAt) || byText(x.roster, y.roster))
  return {
    ...second,
    ...first,
    createdAt: earlier(a.createdAt, b.createdAt)!,
    // What only one side has read is read again, rather than never.
    lastReflectedAt: earlier(a.lastReflectedAt, b.lastReflectedAt),
    briefedUntil: brief.briefedUntil,
    briefed: brief.briefed,
    ...(roster ? { roster: roster.roster } : {}),
    ...(a.read || b.read ? { read: latestOf(a.read, b.read) } : {}),
  }
}

export function joinRoom(lines: readonly RoomLine[], wiped: readonly Wiped[] = []): StoredRoom | null {
  const heads = lines.filter((line): line is RoomHead => "room" in line)
  if (heads.length === 0) return null
  const { room: id, timeZoneAt, ...head } = heads.reduce(joinHeads)
  const gone = new Map<string, string>()
  for (const line of lines) if ("forgotten" in line) gone.set(line.id, earlier(gone.get(line.id) ?? line.forgotten, line.forgotten)!)
  const observations = new Map<string, Observation>()
  const reads = new Map<string, string[]>()
  for (const line of lines) {
    if (!("from" in line)) continue
    if (line.read) reads.set(line.id, [...(reads.get(line.id) ?? []), ...line.read])
    const over = wipes(line, id, wiped)
    // Marked by its id as well, so that what quotes it can tell.
    if (over && !gone.has(line.id)) gone.set(line.id, over.forgotten)
    const known = observations.get(line.id)
    // The copy that heard it first can have answered it, even when the other was given an earlier time for it.
    observations.set(line.id, known ? [known, line].sort((x, y) => order(toldAt(x), toldAt(y)) || order(x.at, y.at) || byText(x, y))[0] : line)
  }
  const kept = [...observations.values()].filter((o) => !gone.has(o.id)).map((o) => {
    // One copy can say what a reply had read when the other doesn't, or says less.
    const read = reads.get(o.id)
    return read ? { ...o, read: [...new Set(read)].sort() } : o
  })
  return {
    room: { id, ...head, observations: newestObservations(kept) },
    ...(timeZoneAt ? { timeZoneAt } : {}),
    forgotten: [...gone].map(([gid, forgotten]) => ({ id: gid, forgotten })),
  }
}

/** What covers an observation of a room, when everything about someone or the room was forgotten. */
const wipes = (o: Observation, room: string, wiped: readonly Wiped[]) => newTo(o, wiped).find((all) => o.at <= all.forgotten && (all.id === `person:${o.from}` || all.id === `room:${room}`))

/** The ones told last, in the order they happened. */
export const newestObservations = (all: readonly Observation[]) => [...all].sort((a, b) => order(toldAt(a), toldAt(b))).slice(-ROOM_LOG_LIMIT).sort((a, b) => order(a.at, b.at))

export function roomLines({ room: { id, observations, ...head }, timeZoneAt, forgotten }: StoredRoom): RoomLine[] {
  return [{ room: id, ...head, ...(timeZoneAt ? { timeZoneAt } : {}) }, SPACER, ...newestObservations(observations), ...forgotten]
}

/** A room after a change on the copy named `copy`. A log that got shorter had something forgotten; one that only moved
 * on let its oldest go. */
export function changedRoom(before: StoredRoom | null, room: RoomLog, now: string, copy: string, wiped: readonly Wiped[]): StoredRoom {
  const { room: old, timeZoneAt, forgotten } = before ?? { room: undefined, timeZoneAt: undefined, forgotten: [] }
  const known = new Set(old?.observations.map((o) => o.id))
  const kept = new Set(room.observations.map((o) => o.id))
  const gone = old && room.observations.length < old.observations.length ? old.observations.filter((o) => !kept.has(o.id)) : []
  const at = room.timeZone === old?.timeZone ? timeZoneAt : now
  return {
    room: { ...room, observations: room.observations.map((o) => (known.has(o.id) ? o : { ...o, by: copy, ...(wipes(o, room.id, wiped) ? { since: lastWiped(wiped) } : {}) })) },
    ...(at ? { timeZoneAt: at } : {}),
    forgotten: [...forgotten, ...gone.map((o) => ({ id: o.id, forgotten: now }))],
  }
}

/** A room as older versions kept it. They numbered its observations, so two copies gave one id to different messages:
 * each gets one of its own, the same on every copy that has it. */
export function olderRoom({ id, observations, seq: _seq, updatedAt: _updatedAt, ...head }: RoomLog & { seq?: number; updatedAt?: string }): RoomLine[] {
  const ids = new Map(observations.map((o) => [o.id, isNumbered(o.id) ? `${o.id}-${shortHash(`${o.from} ${o.at}`)}` : o.id]))
  return [{ room: id, ...head }, ...observations.map((o) => ({ ...o, id: ids.get(o.id)!, ...(o.replyTo ? { replyTo: ids.get(o.replyTo) ?? o.replyTo } : {}) }))]
}

const isNumbered = (id: string) => /^o\d+$/.test(id)

/** The id now of an observation that older evidence cites. When it could be one that was forgotten, it is that one. */
export function citedId({ observationId: id, at }: { observationId: string; at: string }, stored: StoredRoom | null): string {
  if (!stored || !isNumbered(id)) return id
  const heard = stored.room.observations.filter((o) => o.id.startsWith(`${id}-`))
  const forgotten = stored.forgotten.filter((line) => line.id.startsWith(`${id}-`))
  return (heard.find((o) => o.at === at) ?? forgotten[0] ?? (heard.length === 1 ? heard[0] : undefined))?.id ?? id
}

// Rhythms: each copy counts the messages it saw on a line of its own, and the counts add up. Their zone has a line too.

export interface CopyCount extends Pick<PersonRhythm, "utcHourCounts" | "messages" | "activeDays" | "lastDay" | "lastSeenAt"> {
  copy: string
  /** When this copy began this count: one begun before they were forgotten goes. */
  since: string
}
export type Zone = Pick<PersonRhythm, "timeZone" | "timeZoneBasis" | "timeZoneSource"> & { setAt: string }
export type RhythmLine = CopyCount | Zone | { forgotten: string }
export interface StoredRhythm {
  counts: CopyCount[]
  zone?: Zone
  forgotten?: string
}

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

/** Stated by them or their device, then judged by the agent, then guessed from when they write. */
const standing = (zone: Zone) => (zone.timeZoneBasis === "stated" ? 2 : zone.timeZoneSource === "agent" ? 1 : 0)

/** Two versions of one copy's count: it only grows, so the larger is the newer. Of two zones, the one that rests on more
 * stays, or else the one set last. */
export function joinRhythm(lines: readonly RhythmLine[], wipedAt?: string): StoredRhythm {
  const forgotten = lines.map((line) => ("forgotten" in line ? line.forgotten : undefined)).reduce(later, wipedAt)
  const since = (at: string) => forgotten === undefined || at > forgotten
  const counts = new Map<string, CopyCount>()
  for (const line of lines) {
    if (!("copy" in line) || !since(line.since)) continue
    const known = counts.get(line.copy)
    counts.set(line.copy, !known || known.since < line.since ? line : known.since > line.since ? known : combine(known, line, Math.max))
  }
  const zone = lines
    .filter((line): line is Zone => "setAt" in line && since(line.setAt))
    .sort((a, b) => standing(b) - standing(a) || order(b.setAt, a.setAt) || byText(a, b))[0]
  return { counts: [...counts.values()], ...(zone ? { zone } : {}), ...(forgotten ? { forgotten } : {}) }
}

export const rhythmLines = ({ counts, zone, forgotten }: StoredRhythm): RhythmLine[] => [...(forgotten ? [{ forgotten }] : []), ...(zone ? [zone] : []), ...counts]

export const blankCount = (copy: string, since: string): CopyCount => ({ copy, since, utcHourCounts: new Array<number>(24).fill(0), messages: 0, activeDays: 0 })

export type Total = Omit<CopyCount, "copy" | "since">

export function totalCount(counts: readonly CopyCount[]): Total {
  const { copy: _copy, since: _since, ...total } = counts.reduce((a, b) => combine(a, b, (x, y) => x + y), blankCount("", ""))
  return total
}

/** This copy's count with what a change added to the total. */
export function addedTo(own: CopyCount, before: Total, after: Total): CopyCount {
  const added = { ...own, ...after, utcHourCounts: after.utcHourCounts.map((n, hour) => n - before.utcHourCounts[hour]), messages: after.messages - before.messages, activeDays: after.activeDays - before.activeDays }
  return combine(own, added, (x, y) => x + y)
}

// The dream rhythm.

export type StateLine = { dreamEveryHours: number; setAt: string } | { lastDreamAt: string }

/** The rhythm set last, and the latest dream. */
export function joinState(lines: readonly StateLine[]): { every?: Extract<StateLine, { setAt: string }>; state: LivingState } {
  const every = lines.filter((line) => "setAt" in line).sort((a, b) => order(b.setAt, a.setAt) || a.dreamEveryHours - b.dreamEveryHours)[0]
  const lastDreamAt = lines.map((line) => ("lastDreamAt" in line ? line.lastDreamAt : undefined)).reduce(later, undefined)
  return { ...(every ? { every } : {}), state: { dreamEveryHours: every?.dreamEveryHours ?? DEFAULT_DREAM_EVERY_HOURS, ...(lastDreamAt ? { lastDreamAt } : {}) } }
}
