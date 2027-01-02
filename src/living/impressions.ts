// What the agent thinks of a person or a room, and the person's say over it: ask ("what do you think of me?" and why),
// correct ("that's wrong, I actually...") and forget ("forget that" / "forget everything about me").
// None of this touches trust: a friend record is only ever read here.
import { randomUUID } from "node:crypto"

import { emitNervesEvent } from "../observability"
import { isSafeRecordId } from "../util/safe-id"
import type { FriendReader, FriendStore } from "../store"
import { bandOf, comingTime, confirm, dueDay, inSpan, lapsed, lastSaid, limitHolds, movedOn, startStrength, strengthAt, upcoming } from "./math"
import { resolveParty } from "./observe"
import { dayIn, endOfDay, isTimeZone } from "./clock"
import { restate } from "./person-rhythm"
import { latest, rootOf, shortHash, subjectKey, versionOf } from "./join"
import { dueZone } from "./room-clock"
import type { LivingStore } from "./store"
import { withLivingEdit } from "./store"
import type { PersonRhythm, Evidence, Impression, ImpressionBasis, ImpressionKind, Observation, PartyRef, StrengthBand, Subject, WhereaboutsSource } from "./types"
import { AGENT, QUOTE_LIMIT } from "./types"
import { endingOf, isTransit, isWhereKind, onTopic, topicOf } from "./kinds"

/** always: said outright, with no end; for_now: only until a time; guess: worked out from what was said, or from what someone
 * said about a room or somebody else; later: not yet; past: it held for a while and has run out. */
export type Holds = "always" | "for_now" | "guess" | "later" | "past"

export interface ImpressionView {
  id: string
  /** Pass with the id to change these words. Preferences on a friend record have no impression version. */
  version?: string
  /** Who or what it is about, when a person and a room were asked about together. */
  about?: Subject
  kind: ImpressionKind
  text: string
  topic?: string
  /** Whether it holds, when a topic was asked about, or a limit starts later. */
  holds?: Holds
  basis: ImpressionBasis
  band: StrengthBand
  strength: number
  confirmations: number
  /** When it was last said, however lately a reflection confirmed it. */
  lastConfirmedAt: string
  /** When a follow-up is due, or something that repeats next happens. */
  dueAt?: string
  everyDays?: number
  /** Who told you, and the span it holds for. On a follow-up, `agent`: you said you would. */
  saidBy?: PartyRef
  validFrom?: string
  validUntil?: string
  endsWhen?: string
  validFromDay?: string
  validUntilDay?: string
  source?: WhereaboutsSource
  place?: Impression["place"]
  with?: string
  secret?: boolean
  /** They were in transit when this was said and have likely moved on: last known, not where they are now. */
  movedOn?: true
  /** Why: the observations it came from, with a short quote. */
  why: Evidence[]
}

export type Refusal = { ok: false; status: "invalid" | "not_found" | "refused"; message: string }

type Stale = {
  ok: false
  status: "stale"
  message: string
  choices: (Pick<Impression, "id" | "text" | "saidBy" | "validFrom" | "validUntil" | "endsWhen"> & { version: string })[]
}

export const IMPRESSION_KINDS: readonly ImpressionKind[] = ["trait", "preference", "norm", "matters", "works_on", "follow_up", "whereabouts", "relation", "limit"]
const KINDS: ReadonlySet<string> = new Set<ImpressionKind>(IMPRESSION_KINDS)

export function isImpressionKind(value: unknown): value is ImpressionKind {
  return typeof value === "string" && KINDS.has(value)
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

/** Whether it is something the agent said it would do. */
export const promised = (item: Pick<Impression, "kind" | "saidBy">): boolean => item.kind === "follow_up" && item.saidBy === AGENT

/** The due time to show. Something that happens again and again is never past. */
function dueNext({ kind, dueAt, everyDays }: Impression, now: Date, zone?: string): string | undefined {
  return dueAt && everyDays && kind !== "follow_up" ? comingTime({ dueAt, everyDays }, now, zone) : dueAt
}

/** "by Dec 30, then every 2 weeks", "was due Dec 23", "next Jan 7, then every week"; nothing without a date. */
export function describeDue(item: Pick<ImpressionView, "kind" | "dueAt" | "everyDays">, now: Date, zone = "UTC"): string {
  if (!item.dueAt) return ""
  const day = dueDay(item.dueAt, zone)
  const lead = item.kind !== "follow_up" ? "next" : day < dayIn(now, zone) ? "was due" : "by"
  return `${lead} ${shortDate(day)}${thenEvery(item.everyDays)}`
}

/** ", then every 2 weeks", or nothing for what happens once. */
export function thenEvery(everyDays: number | undefined): string {
  if (!everyDays) return ""
  const [n, unit] = everyDays % 7 === 0 ? [everyDays / 7, "week"] : [everyDays, "day"]
  return `, then every ${n === 1 ? unit : `${n} ${unit}s`}`
}

/** `zone`: where it is about, which says when today is over. */
export function view(impression: Impression, now: Date, zone?: string): ImpressionView {
  const dueAt = dueNext(impression, now, zone)
  const strength = strengthAt(impression, now)
  return {
    id: impression.id,
    version: versionOf(impression),
    kind: impression.kind,
    text: impression.text,
    ...(impression.kind === "limit" && upcoming(impression, now) ? { holds: "later" as const } : {}),
    ...pick(impression, ["topic"]),
    // A plan is the agent's idea, whoever's words it came from. Older versions saved some as said outright.
    basis: impression.kind === "follow_up" && !promised(impression) ? "inferred" : impression.basis,
    band: bandOf(strength),
    strength: round(strength),
    confirmations: impression.confirmations,
    // A location is as old as it says, not as the message that carried it.
    lastConfirmedAt: impression.source === "shared_location" ? impression.lastConfirmedAt : lastSaid(impression),
    ...(dueAt ? { dueAt } : {}),
    ...pick(impression, ["everyDays", "saidBy", "validFrom", "validUntil", "validFromDay", "validUntilDay", "endsWhen", "source", "place", "with", "secret"]),
    ...(movedOn(impression, now) ? { movedOn: true as const } : {}),
    why: impression.evidence,
  }
}

function pick<K extends keyof Impression>(impression: Impression, keys: readonly K[]): Partial<Pick<Impression, K>> {
  const out: Partial<Pick<Impression, K>> = {}
  for (const key of keys) if (impression[key] !== undefined) out[key] = impression[key]
  return out
}

/** Whether a kind is what someone is like and likes, or how a room works, rather than something to do or where people are. */
export const ofTheirs = (kind: ImpressionKind): boolean => kind !== "follow_up" && !isWhereKind(kind)

/** Whether it is what someone likes or how a room works, and held only for a while that has run out. A limit that ran out
 * isn't one: whoever it kept something from still shouldn't read it. */
export function ranOut(impression: Pick<Impression, "kind" | "validFrom" | "validUntil">, now: Date): boolean {
  return ofTheirs(impression.kind) && !inSpan(impression, now) && !upcoming(impression, now)
}

function holds(item: ImpressionView, now: Date): Holds {
  if (upcoming(item, now)) return "later"
  if (ranOut(item, now)) return "past"
  if (item.basis === "inferred") return "guess"
  return item.validUntil || item.source === "shared_location" || isTransit(item) ? "for_now" : "always"
}

/** Live impressions about a subject, strongest first: future limits stay; faded ones and done follow-ups are left out. Stated
 * relationship preferences already on the friend record appear as stated lines, so there is one picture.
 * `outside`: also what doesn't hold yet, and what held only for a while and has run out. */
export async function liveImpressions(friends: FriendReader, living: LivingStore, subject: Subject, now: Date, outside = false): Promise<ImpressionView[]> {
  const saved = await living.getImpressions(subject)
  const zone = saved.some((impression) => impression.everyDays) ? await dueZone(friends, living, subject) : undefined
  const views = saved
    .filter((impression) => !impression.doneAt && !lapsed(impression, now))
    .map((impression) => view(impression, now, zone))
    .filter((item) => item.band !== "faded" || (item.kind === "limit" && upcoming(item, now)) || (outside && (upcoming(item, now) || ranOut(item, now))))
  if ("person" in subject) {
    const friend = await friends.get(subject.person)
    for (const [key, preference] of Object.entries(friend?.relationshipPolicy?.preferences ?? {})) {
      if (preference.provenance !== "stated" || (preference.expiresAt && Date.parse(preference.expiresAt) <= now.getTime())) continue
      views.push({
        id: `preference:${key}`,
        kind: "preference",
        text: `${key}: ${String(preference.value)}`,
        basis: "stated",
        band: "strong",
        strength: 1,
        confirmations: preference.version,
        lastConfirmedAt: friend!.updatedAt,
        ...(preference.expiresAt ? { validUntil: preference.expiresAt } : {}),
        why: [{ room: "relationship policy", observationId: preference.source, at: friend!.updatedAt }],
      })
    }
  }
  return views.sort((a, b) => b.strength - a.strength)
}

/** What someone does with impressions: see them, change or forget one, or forget everything about the subject. */
type Act = "see" | "change" | "forget_all" | "clock"
type Access = ((item: { id: string; saidBy?: PartyRef }) => boolean) & { refusal?: Refusal }

/** Which impressions of a subject someone may see or change. The agent: all of them. Room limits belong to their setter;
 * forgetting a room is refused while any limit is protected. The person: all, except that a limit someone else set about them stays when they change or forget. While one
 * is secret, or not known not to be, they also see and change only what they said themselves and what you learned in
 * rooms they spoke in, since the rest can give away what it keeps. Whoever said something about someone else: that.
 * Anyone else is refused. */
async function mayAccess(friends: FriendStore, living: LivingStore, subject: Subject, askedBy: string | undefined, now: Date, act: Act, current?: Impression[]): Promise<Refusal | Access> {
  const asker = askedBy === undefined ? AGENT : await resolveParty(friends, askedBy)
  if (asker === AGENT) return () => true
  const all = current ?? await living.getImpressions(subject)
  if ("person" in subject && asker !== subject.person) {
    if (act !== "forget_all" && all.some((item) => item.saidBy === asker)) return (item) => item.saidBy === asker
    return { ok: false, status: "refused", message: "what the agent thinks of someone is theirs to ask about: only that person can see or change it" }
  }
  const theirRooms = new Set((await living.listRooms()).filter((room) => room.observations.some((o) => o.from === asker)).map((room) => room.id))
  const setters = "room" in subject
    ? (await Promise.all(all.filter((item) => item.kind === "limit").map(async (item) => ({
      item, setter: item.saidBy ? await resolveParty(friends, item.saidBy) : undefined,
    }))))
    : []
  if ("room" in subject && !theirRooms.has(subject.room)) {
    const mine = new Set(setters.filter(({ setter }) => setter === asker).map(({ item }) => item.id))
    if (act !== "forget_all" && act !== "clock" && mine.size) return Object.assign(
      (item: { id: string }) => mine.has(item.id),
      { refusal: { ok: false, status: "refused", message: "Your recorded messages have left the room. You can still read, change or lift your own limits. Ask a current room member to edit ordinary impressions; another setter's limits remain theirs to change or lift." } satisfies Refusal },
    )
    return { ok: false, status: "refused", message: "only someone who has been in this room can see or change what the agent thinks of it" }
  }
  const roomLimits = act !== "see" ? setters.filter(({ setter }) => setter !== asker).map(({ item }) => item) : []
  if (act === "forget_all" && roomLimits.length) return {
    ok: false, status: "refused",
    message: `Nothing was forgotten. The room stays: ${stays(roomLimits)}. Ask the setter to lift their limit, or the agent's owner to review a limit whose setter is unknown. To forget an ordinary impression, call impressions, then forget with its impression id and version; that does not forget the whole room.`,
  }
  const others = ("person" in subject ? all : await living.getImpressions({ person: asker })).filter((item) => item.kind === "limit" && item.saidBy && item.saidBy !== asker)
  const limits = others.filter((item) => limitHolds(item, now))
  const safe = (item: Impression) => item.saidBy === asker || ((!item.saidBy || item.saidBy === AGENT) && item.evidence.length > 0 && item.evidence.every((e) => theirRooms.has(e.room)))
  const guarded = act !== "forget_all" && limits.some((item) => item.secret !== false) ? all.filter((item) => !safe(item)) : []
  // Expiry lifts the restriction, but doesn't let the subject read the original words through an edit.
  const held = new Set([...guarded, ...roomLimits, ...(act === "see" ? [] : act === "change" ? others : limits)].map((item) => item.id))
  return (item) => !held.has(item.id)
}

/** What to tell someone about what they may not see or change, when any of it is secret. */
const kept = (held: readonly Impression[]) =>
  held.some((item) => item.secret !== false && (item.kind === "limit" || "room" in item.about)) ? ". Tell them something is being kept back, not what it is, and never that there is nothing" : ""
const stays = (held: readonly Impression[]) =>
  `only whoever said it can change or lift it${kept(held)}` +
  (held.some((item) => item.kind === "limit" && "room" in item.about && !item.saidBy) ? ". Ask the agent's owner to review a room limit whose setter was not recorded" : "")

async function checkSubject(friends: FriendStore, living: LivingStore, subject: Subject): Promise<Refusal | null> {
  if ("person" in subject) {
    if (await friends.get(subject.person)) return null
    return { ok: false, status: "not_found", message: `no friend record has id '${subject.person}'; call list_friends or resolve_party to find them` }
  }
  if (await living.getRoom(subject.room)) return null
  return { ok: false, status: "not_found", message: `no room '${subject.room}' has been observed; call observe with its events first` }
}

const nameSubject = async (about: Subject, names: (id: string) => Promise<string>) => ("person" in about ? await names(about.person) : `room ${about.room}`)

/** Whether a room is this person's own chat with the agent. */
async function ownChat(living: LivingStore, room: string, person: string): Promise<boolean> {
  const log = await living.getRoom(room)
  return log?.kind === "direct" && log.observations.every((o) => o.from === AGENT || o.from === person)
}

/** `room`: with a person, what you think of that room as well. In their own chat theirs come first; anywhere else the
 * room's do. `topic`: only what is on it, each saying whether it holds. */
export async function askImpressions(
  friends: FriendStore,
  living: LivingStore,
  input: { about: Subject; room?: string; topic?: string; askedBy?: string; now?: Date },
): Promise<{ ok: true; about: Subject; impressions: ImpressionView[]; summary: string } | Refusal> {
  const now = input.now ?? new Date()
  const topic = topicOf(input.topic)
  if (input.topic !== undefined && !topic) return { ok: false, status: "invalid", message: "topic must be a word or two for what you are asking about, such as email" }
  const subjects = [input.about]
  if ("person" in input.about && input.room !== undefined) {
    const room = { room: input.room }
    if (await ownChat(living, input.room, input.about.person)) subjects.push(room)
    else subjects.unshift(room)
  }
  const names = await nameLookup(friends)
  const impressions: ImpressionView[] = []
  const lines: string[] = []
  const held: Impression[] = []
  const others = new Map<string, string>()
  let untold = 0
  for (const about of subjects) {
    const may = (await checkSubject(friends, living, about)) ?? (await mayAccess(friends, living, about, input.askedBy, now, "see"))
    if (typeof may !== "function") return may
    const zone = await dueZone(friends, living, about)
    for (const item of (await liveImpressions(friends, living, about, now, topic !== undefined)).filter(may)) {
      if (topic && !onTopic(item, topic)) {
        if (item.topic) others.set(item.topic.toLowerCase(), others.get(item.topic.toLowerCase()) ?? item.topic)
        else if (ofTheirs(item.kind)) untold += 1
        continue
      }
      const shown: ImpressionView = { ...item, ...(subjects.length > 1 ? { about } : {}), ...(topic ? { holds: holds(item, now) } : {}) }
      impressions.push(shown)
      lines.push(`${subjects.length > 1 ? `${await nameSubject(about, names)}: ` : ""}${await askedLine(shown, names, now, (await zoneOf(living, about, item.saidBy)) ?? zone)}`)
    }
    // Counted whatever the topic, so asking about one doesn't tell that something on it is kept back.
    held.push(...(await living.getImpressions(about)).filter((item) => !may(item) && !item.doneAt && !lapsed(item, now) && (upcoming(item, now) || view(item, now).band !== "faded")))
  }
  if (topic && impressions.length === 0) lines.push(`Nothing about ${JSON.stringify(topic)}.`)
  if (others.size > 0) lines.push(`Other topics: ${[...others.values()].sort().join(", ")}.`)
  if (untold > 0) lines.push(`${untold} more ${untold === 1 ? "has" : "have"} no topic; ask without one to see ${untold === 1 ? "it" : "them"}.`)
  if (held.length > 0) lines.push(`Left out: ${held.length} they may not see${kept(held)}.`)
  return { ok: true, about: input.about, impressions, summary: lines.join("\n") || "No impressions yet." }
}

/** The time zone a day is meant in: of whom or where it is about, or else of whoever said it. */
export async function zoneOf(living: LivingStore, about: Subject, saidBy?: string): Promise<string | undefined> {
  const own = "person" in about ? await living.getRhythm(about.person) : await living.getRoom(about.room)
  return own?.timeZone ?? (saidBy ? await speakerZone(living, saidBy) : undefined)
}

/** Someone with no friend record goes by a handle, which has no rhythm. */
export async function speakerZone(living: LivingStore, id: string): Promise<string | undefined> {
  return id !== AGENT && isSafeRecordId(id) ? (await living.getRhythm(id))?.timeZone : undefined
}

/** Whether it is a day with no time, such as 2026-12-22. */
export const isDay = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())

/** The day a whole-day end names: "2026-12-22", or its last minute in UTC, which a model often writes for it. */
export function wholeDay(value: unknown): string | undefined {
  return isDay(value) || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T23:59(:59(\.\d+)?)?Z$/.test(value.trim())) ? value.trim().slice(0, 10) : undefined
}

/** Whether one is over before the other begins, so they are two things and not one said again. */
export function apart(a: Pick<Impression, "validFrom" | "validUntil">, b: Pick<Impression, "validFrom" | "validUntil">): boolean {
  const before = (x: typeof a, y: typeof a) => x.validUntil !== undefined && y.validFrom !== undefined && x.validUntil <= y.validFrom
  return before(a, b) || before(b, a)
}

/** The last day something held, where they are: "Dec 20". An end that isn't a whole day gives its time when no time zone is known. */
function lastDayHeld(validUntil: string, zone?: string): string {
  if (validUntil.endsWith("T00:00:00.000Z")) return shortDate(lastDay(validUntil))
  return zone ? shortDate(dayIn(new Date(Date.parse(validUntil) - 1), zone)) : `${shortDate(validUntil)}, ${validUntil.slice(11, 16)} UTC`
}

async function askedLine(item: ImpressionView, names: (id: string) => Promise<string>, now: Date, zone?: string): Promise<string> {
  const where = isWhereKind(item.kind)
  const due = describeDue(item, now, zone)
  if (promised(item)) return `you promised${due ? `, ${due}` : ""}: ${item.text}`
  const text = `${item.text}${due ? ` (${due})` : ""}`
  if (!item.holds) return where ? await describeImpression(item, names, now, zone) : `${item.band}${item.basis === "stated" ? ", said outright" : ""}: ${text}`
  const label = { always: "always", for_now: "for now", guess: "a guess", later: "not yet", past: "past" }[item.holds]
  if (where) return `${label}: ${await describeImpression(item, names, now, zone)}`
  const last = item.validUntil && lastDayHeld(item.validUntil, zone)
  const span = item.holds === "later" ? `, from ${shortDate(item.validFrom!)}` : last ? `, until ${last}` : ""
  return `${label}${span}: ${text}`
}

export function sameText(a: string, b: string): boolean {
  const normal = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
  return normal(a) === normal(b)
}

/** Two that say one thing, as when two copies of the agent each heard it. */
const saysSame = (a: Impression, b: Impression) => rootOf(a) !== rootOf(b) && a.kind === b.kind && a.saidBy === b.saidBy && a.with === b.with && sameText(a.text, b.text)

/** A saved id may now name another copy's wording. Offer only the versions this caller can change, never their evidence. */
function stale(list: Impression[], held: Impression[], root: string, action: "correct" | "forget", now: Date, refusal?: Refusal): Stale | Refusal {
  const family = list.filter((item) => rootOf(item) === root && ("room" in item.about || item.kind !== "limit" || limitHolds(item, now)))
  if (!family.length) return { ok: false, status: "not_found", message: `no impression '${root}' about this subject; call impressions to see their ids` }
  const choices = family.filter((item) => !held.includes(item)).map((item) => ({
    id: item.id, version: versionOf(item), text: item.text, ...pick(item, ["saidBy", "validFrom", "validUntil", "endsWhen"]),
  }))
  if (!choices.length) return refusal ?? { ok: false, status: "refused", message: `it stays: ${stays(held)}` }
  const field = action === "correct" ? "replaces" : "impression"
  return { ok: false, status: "stale", message: `I couldn't match that id to the words you saw. Nothing changed. Pick the wording you meant from choices and call ${action} again with its id as ${field} and its version.`, choices }
}

function invalidTarget(id?: string, version?: string): Refusal | undefined {
  const missing = (value: string) => typeof value !== "string" || !value.trim()
  if ((id !== undefined && missing(id)) || (version !== undefined && (!id || missing(version)))) {
    return { ok: false, status: "invalid", message: "Call impressions and pass the id and version from the same entry. Neither can be blank." }
  }
}

async function prepareEdit(friends: FriendStore, living: LivingStore, input: { about: Subject; askedBy?: string; version?: string }, now: Date, action: "correct" | "forget", id?: string) {
  const { about, askedBy, version } = input
  const current = await living.getImpressions(about)
  const may = await mayAccess(friends, living, about, askedBy, now, action === "forget" && !id ? "forget_all" : "change", current)
  if (action === "forget" && typeof may !== "function") return may
  const held = current.filter((item) => typeof may !== "function" || !may(item))
  const named = current.find((item) => item.id === id)
  if (named && typeof may === "function" && !may(named) && may.refusal) return may.refusal
  if (id) {
    const split = named?.of || current.some((item) => item.of === id)
    if (!named || held.includes(named) || (version === undefined ? split : version !== versionOf(named))) return stale(current, held, named?.of ?? id, action, now, typeof may === "function" ? may.refusal : undefined)
  }

  // Access, duplicate detection and the evidence to erase all depend on the same snapshot.
  const snapshot = (named || "room" in about) && JSON.stringify(current)
  const update = async (change: (list: Impression[]) => Impression[]) => {
    let moved: string | undefined
    let roomChanged = false
    const saved = await living.updateImpressions(about, (list, hadOtherWording) => {
      if (!named && "room" in about && JSON.stringify(list) !== snapshot) {
        roomChanged = true
        return list
      }
      if (named && (JSON.stringify(list) !== snapshot || (version === undefined && hadOtherWording?.(named)))) {
        moved = rootOf(named)
        return list
      }
      return change(list)
    })
    if (roomChanged) return { ok: false, status: "refused", message: `The room's impressions changed while you were asking. Nothing changed. Call impressions, then retry ${action}.` } satisfies Refusal
    if (!moved) return saved
    const allowed = await mayAccess(friends, living, about, askedBy, now, "change", saved)
    if (typeof allowed !== "function") return allowed
    return stale(saved, saved.filter((item) => !allowed(item)), moved, action, now, allowed.refusal)
  }
  return { current, named, held, may, update }
}

/** The same for the same words out of the same message, so what two copies of the agent both learned is one impression. */
function impressionId({ about, kind, text, evidence, endsWhen }: { about: Subject; kind: ImpressionKind; text: string; evidence: Evidence[]; endsWhen?: string }): string {
  if (evidence.length === 0) return `i-${randomUUID()}`
  const quoted = evidence.filter((e) => e.quote?.includes(text))
  const from = (quoted.length > 0 ? quoted : evidence).map((e) => `${e.room} ${e.observationId}`).sort()
  return `i-${shortHash(JSON.stringify([subjectKey(about), kind, text, from, ...(endsWhen ? [{ endsWhen }] : [])]), 32)}`
}

/** An observation as the reason for an impression. */
export function evidenceOf(room: string, { id, at, text }: Observation): Evidence {
  return { room, observationId: id, at, ...(text ? { quote: text.slice(0, QUOTE_LIMIT) } : {}) }
}

/** An impression with more evidence, each observation once. */
export function withEvidence(impression: Impression, evidence: Evidence[]): Impression {
  const seen = new Set(impression.evidence.map((e) => `${e.room}\u0000${e.observationId}`))
  return { ...impression, evidence: latest([...impression.evidence, ...evidence.filter((e) => !seen.has(`${e.room}\u0000${e.observationId}`))]) }
}

export function newImpression(input: {
  about: Subject
  kind: ImpressionKind
  text: string
  basis: ImpressionBasis
  evidence: Evidence[]
  dueAt?: string
  now: Date
  extra?: Partial<Pick<Impression, "topic" | "dueAt" | "everyDays" | "lastDueAt" | "saidBy" | "validFrom" | "validUntil" | "validFromDay" | "validUntilDay" | "endsWhen" | "source" | "place" | "with" | "secret">>
}): Impression {
  return {
    id: impressionId({ ...input, endsWhen: input.extra?.endsWhen }),
    about: input.about,
    kind: input.kind,
    text: input.text,
    basis: input.basis,
    strength: startStrength(input.basis),
    confirmations: 0,
    formedAt: input.now.toISOString(),
    lastConfirmedAt: input.now.toISOString(),
    saidAt: input.evidence.map((e) => e.at).sort().at(-1) ?? input.now.toISOString(),
    ...(input.dueAt ? { dueAt: input.dueAt } : {}),
    ...input.extra,
    evidence: latest(input.evidence),
  }
}

/** What a correction can be about: an impression's kind, or their time zone (`time_zone`: an IANA zone
 * such as Europe/Dublin). */
export type CorrectKind = ImpressionKind | "time_zone"

export interface CorrectInput {
  about: Subject
  /** What is true, in the words of whoever said it. */
  text: string
  kind?: CorrectKind
  /** What it is about, in plain words (email, food). */
  topic?: string
  /** The impression this replaces, when they are correcting one. */
  replaces?: string
  /** The version read with replaces. Required after copies have split the impression. */
  version?: string
  /** Who said it, when it is a person: the subject themselves, or (trust friend or family) someone telling you about them. */
  askedBy?: string
  /** A relation's other person: a friend id. */
  with?: string
  /** A limit: false when it isn't kept from the person it is about. */
  secret?: boolean
  /** The span it holds for, ISO times: a trip, or a limit for a while. */
  from?: string
  until?: string
  /** A limit's ending event, in the person's words; no date is guessed for it. */
  endsWhen?: string
  /** Where they said it, so the stated impression can say why. */
  evidence?: { room: string; observationId: string }
  now?: Date
}

export interface ClockCorrection {
  timeZone?: string
}

export type CorrectResult =
  | { ok: true; status: "corrected" | "confirmed" | "added"; before?: ImpressionView; after: ImpressionView; saved: string }
  | { ok: true; status: "corrected"; clock: { before: ClockCorrection; after: ClockCorrection } }
  | Stale
  | Refusal

export const TELLS_ABOUT_OTHERS: ReadonlySet<string> = new Set(["friend", "family"])

/** Who is telling, and whether they may: the agent, the subject themselves, someone in the room, or someone trusted
 * (friend or family) telling about another person. */
async function teller(friends: FriendStore, living: LivingStore, subject: Subject, askedBy: string | undefined, act: "change" | "clock" = "change"): Promise<{ saidBy?: PartyRef; aboutOther: boolean } | Refusal> {
  if (askedBy === undefined) return { aboutOther: false }
  const asker = await resolveParty(friends, askedBy)
  if (asker === AGENT) return { aboutOther: false }
  if ("person" in subject && asker !== subject.person) {
    const trust = (await friends.get(asker))?.trustLevel
    if (trust && TELLS_ABOUT_OTHERS.has(trust)) return { saidBy: asker, aboutOther: true }
    return { ok: false, status: "refused", message: "only the person themselves, or someone you trust as a friend or family, can tell you about them" }
  }
  const may = await mayAccess(friends, living, subject, askedBy, new Date(), act)
  return typeof may === "function" ? { saidBy: asker, aboutOther: false } : may
}

function isoOrUndefined(value: string | undefined, endOfDay = false): string | undefined | null {
  if (value === undefined) return undefined
  if (Number.isNaN(Date.parse(value))) return null
  // "until the 9th" means through the 9th.
  const day = endOfDay && isDay(value) ? 86_400_000 : 0
  return new Date(Date.parse(value) + day).toISOString()
}

/** The last day a span holds: an end at midnight UTC belongs to the day before. */
export function lastDay(validUntil: string): string {
  return validUntil.endsWith("T00:00:00.000Z") ? new Date(Date.parse(validUntil) - 1).toISOString() : validUntil
}

/** Someone's word for what is true becomes a stated impression: strong, and slow to fade or (a relation, a limit, a
 * span) not fading at all. The impression it replaces goes. */
export function correctImpression(friends: FriendStore, living: LivingStore, input: CorrectInput): Promise<CorrectResult> {
  return withLivingEdit(living, input.about, () => correctNow(friends, living, input))
}

async function correctNow(friends: FriendStore, living: LivingStore, input: CorrectInput): Promise<CorrectResult> {
  const invalid = invalidTarget(input.replaces, input.version)
  if (invalid) return invalid
  const text = typeof input.text === "string" ? input.text.trim() : ""
  if (text === "") return { ok: false, status: "invalid", message: "text is required: what is true, in their words" }
  if (input.kind !== undefined && !isImpressionKind(input.kind) && input.kind !== "time_zone") {
    return { ok: false, status: "invalid", message: `kind must be ${IMPRESSION_KINDS.join(", ")} or time_zone` }
  }
  const topic = topicOf(input.topic)
  if (input.topic !== undefined && !topic) return { ok: false, status: "invalid", message: "topic must be a word or two for what it is about, such as email" }
  const endsWhen = endingOf(input.endsWhen)
  if (input.endsWhen !== undefined && !endsWhen) return { ok: false, status: "invalid", message: `endsWhen must be the ending event in their words, 1 to ${QUOTE_LIMIT} characters` }
  if (endsWhen !== undefined && input.kind !== undefined && input.kind !== "limit") return { ok: false, status: "invalid", message: "endsWhen is only for a limit; omit it for other kinds" }
  const validFrom = isoOrUndefined(input.from)
  const validUntil = isoOrUndefined(input.until, true)
  if (validFrom === null || validUntil === null) return { ok: false, status: "invalid", message: "from and until must be ISO times, such as 2026-12-22 or 2026-12-22T18:00:00Z" }
  if (validFrom && validUntil && validUntil <= validFrom) return { ok: false, status: "invalid", message: "until must be after from" }
  const notFound = await checkSubject(friends, living, input.about)
  if (notFound) return notFound
  const who = await teller(friends, living, input.about, input.askedBy, input.kind === "time_zone" ? "clock" : "change")
  if ("ok" in who) return who
  const now = input.now ?? new Date()
  if (input.kind === "time_zone") {
    if (input.replaces) return { ok: false, status: "invalid", message: "a time zone does not replace an impression; omit replaces and version" }
    if (who.aboutOther) return { ok: false, status: "refused", message: "someone's time zone is theirs to set: only they, or a sense on their device, can say it" }
    return correctClock(living, input.about, text, now)
  }
  const edit = await prepareEdit(friends, living, input, now, "correct", input.replaces)
  if ("ok" in edit) return edit
  const { current, named: replaced, held, may } = edit
  const heldIds = new Set(held.map((impression) => impression.id))
  const kind = input.kind ?? replaced?.kind ?? (input.secret === undefined && endsWhen === undefined ? "trait" : "limit")
  if (endsWhen !== undefined && kind !== "limit") return { ok: false, status: "invalid", message: "endsWhen is only for a limit; omit it for other kinds" }
  let withId: string | undefined
  if (kind === "relation") {
    withId = input.with ? await resolveParty(friends, input.with) : replaced?.with
    if (!withId || !(await friends.get(withId))) return { ok: false, status: "invalid", message: "a relation needs with: the friend id of the other person (resolve_party creates one for someone you don't talk to)" }
  }

  // Someone else's words can't become what this person likes, unless whoever said them is telling you about this person.
  if ("person" in input.about && input.evidence && kind !== "follow_up" && !isWhereKind(kind)) {
    const { room, observationId } = input.evidence
    const from = (await living.getRoom(room))?.observations.find((o) => o.id === observationId)?.from
    if (from && from !== AGENT && from !== input.about.person && from !== who.saidBy) {
      const names = await nameLookup(friends)
      const name = await names(from)
      return { ok: false, status: "refused", message: `${name} said that, not ${await names(input.about.person)}. If it is about ${name}, save it with person "${from}". If ${name} was telling you about ${await names(input.about.person)}, pass askedBy "${from}"` }
    }
  }

  const quote = input.evidence ? await quoteOf(living, input.evidence.room, input.evidence.observationId) : undefined
  const evidence: Evidence[] = input.evidence ? [{ ...input.evidence, at: now.toISOString(), ...(quote ? { quote } : {}) }] : []
  // What someone asks for today holds until midnight where they are.
  const zone = await zoneOf(living, input.about, who.saidBy)
  const day = kind !== "follow_up" ? wholeDay(input.until) : undefined
  let until = day ? endOfDay(day, zone ?? "UTC") : validUntil
  // With no time zone known, a day just over in UTC can still be today where they are.
  if (day && !zone && until! <= now.toISOString() && now.getTime() - Date.parse(until!) < 12 * 3_600_000) until = endOfDay(dayIn(now, "UTC"), "UTC")
  const extra: Partial<Impression> = {
    ...(who.saidBy ? { saidBy: who.saidBy } : "room" in input.about && replaced?.saidBy ? { saidBy: replaced.saidBy } : {}),
    ...(validFrom ? { validFrom } : {}),
    ...(until ? { validUntil: until } : {}),
    ...(endsWhen ? { endsWhen } : {}),
    ...(kind === "limit" && "room" in input.about ? {
      validFromDay: isDay(input.from) ? input.from.trim() : undefined,
      validUntilDay: isDay(input.until) && until ? dayIn(new Date(Date.parse(until) - 1), zone ?? "UTC") : undefined,
    } : {}),
    ...(kind === "whereabouts" ? { source: "said" as const } : {}),
    ...(withId ? { with: withId } : {}),
    // A follow-up in new words is due when it was, and still promised.
    ...(kind === "follow_up" && replaced?.kind === kind ? { ...pick(replaced, ["dueAt", "everyDays", "lastDueAt"]), ...(promised(replaced) ? { saidBy: AGENT } : {}) } : {}),
  }
  // Saying the same thing again confirms it: same words, from the same teller, and for where someone is, who they are
  // to someone or a limit, the same kind and person. Something whose span has ended is not confirmed, it is said anew.
  const where = isWhereKind(kind)
  const same = current.find(
    (impression) =>
      (!replaced || rootOf(impression) !== rootOf(replaced)) &&
      !impression.doneAt &&
      !lapsed(impression, now) &&
      sameText(impression.text, text) &&
      impression.saidBy === who.saidBy &&
      (inSpan(impression, now) || upcoming(impression, now)) &&
      !(ofTheirs(kind) && apart(impression, extra)) &&
      (where || isWhereKind(impression.kind) ? impression.kind === kind && impression.with === withId : true),
  )
  // Said again or in new words, a limit stays secret, and one that wasn't is judged anew, unless they say which.
  const secret = kind === "limit" ? (input.secret ?? (replaced?.secret || same?.secret || undefined)) : undefined
  const under = topic ?? replaced?.topic ?? same?.topic
  if (under) extra.topic = under
  let after: Impression
  let status: "corrected" | "confirmed" | "added"
  if (same) {
    // The span is what they said this time.
    const { validFrom: _from, validUntil: _until, validFromDay: _fromDay, validUntilDay: _untilDay, endsWhen: _endsWhen, ...confirmed } = confirm(same, "stated", now)
    // Something asked for once doesn't end what they always want; replaces does.
    const lasting = ofTheirs(same.kind) && same.basis === "stated" && !same.validUntil && until && until > now.toISOString()
    after = { ...confirmed, ...extra, ...(lasting ? { validFrom: undefined, validUntil: undefined, validFromDay: undefined, validUntilDay: undefined } : {}), secret, evidence: latest([...same.evidence, ...evidence]) }
    status = replaced ? "corrected" : "confirmed"
  } else {
    after = newImpression({ about: input.about, kind, text, basis: "stated", evidence, now, extra: { ...extra, secret } })
    // A limit in new words is still that limit, so what it ruled out stays ruled out.
    if (kind === "limit" && replaced?.kind === "limit") after.id = replaced.id
    status = replaced ? "corrected" : "added"
  }
  const previous = current.find((item) => item.id === after.id)
  if ("room" in input.about && !who.saidBy && after.kind === "limit" && previous?.saidBy) after = { ...after, saidBy: previous.saidBy }
  if (typeof may === "function" && !may(after) && may.refusal) return may.refusal
  if (heldIds.has(after.id)) return { ok: false, status: "refused", message: `it stays: ${stays(held)}` }
  const written = await edit.update((list) => [
    ...list.filter((impression) => impression.id !== after.id && !(replaced && (impression.id === replaced.id || (saysSame(impression, replaced) && !heldIds.has(impression.id))))),
    after,
  ])
  if (!Array.isArray(written)) return written
  // The store adds the replaced version to the history, which changes the version we must return.
  const stored = written.find((item) => item.id === after.id || (item.of === after.id && item.text === after.text && !current.some((old) => old.id === item.id)))
  if (!stored) return { ok: false, status: "not_found", message: "The corrected impression is no longer there. Call impressions to see what remains." }
  emitNervesEvent({ component: "friends", event: "friends.impression_corrected", message: "corrected an impression", meta: { status, kind } })
  const names = await nameLookup(friends)
  const subjectName = await nameSubject(input.about, names)
  const result = view(stored, now)
  const saved = `Saved: ${subjectName}: ${await describeImpression(result, names, now, zone)}.${stored.topic ? ` Under ${JSON.stringify(stored.topic)}.` : ""}`
  return { ok: true, status, ...(replaced ? { before: view(replaced, now) } : {}), after: result, saved }
}

/** A friend's name by id, cached for one call. */
export async function nameLookup(friends: FriendReader): Promise<(id: string) => Promise<string>> {
  const cache = new Map<string, string>()
  return async (id: string) => {
    if (!cache.has(id)) cache.set(id, (await friends.get(id))?.name ?? id)
    return cache.get(id)!
  }
}

/** "Dec 21", in UTC so every reader sees the same date. */
export function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
}

export const secondsSince = (at: string, now: Date) => Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 1000))

/** "just now", "4m ago", "1h40m ago", "3d ago". */
export function ago(seconds: number): string {
  if (seconds < 60) return "just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  if (seconds < 86400) return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ""} ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

/** One impression as a line: what, its span, and who said it when; where someone is says how long ago for the first
 * day, and reads as last known once they have likely moved on. A limit is always the quote, never a conclusion.
 * `time` keeps clock times in a room limit's span; whole days keep their day-only wording. */
export async function describeImpression(item: ImpressionView, names: (id: string) => Promise<string>, now: Date, zone?: string, spanPrecision: "day" | "time" = "day"): Promise<string> {
  // Everything said here was said outright: by someone, or to you directly.
  const said = item.saidBy ? `${await names(item.saidBy)} said` : "said outright"
  const age = secondsSince(item.lastConfirmedAt, now)
  if (item.movedOn) return `last known, ${said} ${ago(age)}: ${item.text}; likely moved on since; ask or read their messages`
  const when = item.kind === "whereabouts" && age < 86400 ? ago(age) : shortDate(item.lastConfirmedAt)
  const by = `${said}, ${when}`
  const from = item.validFrom && (spanPrecision === "time" ? item.validFromDay ? shortDate(item.validFromDay) : spanDate(item.validFrom, zone) : shortDate(item.validFrom))
  const last = item.validUntil && (spanPrecision === "time" ? item.validUntilDay ? shortDate(item.validUntilDay) : spanDate(item.validUntil, zone) : ofTheirs(item.kind) || zone ? lastDayHeld(item.validUntil, zone) : shortDate(lastDay(item.validUntil)))
  const span =
    from && last ? `, ${from} to ${last}`
    : last ? `, until ${last}`
    : from ? `, from ${from}`
    : ""
  // "Don't do it again" doesn't say what it is about.
  const unsaid = item.topic && !onTopic({ text: item.text }, item.topic) ? ` on ${item.topic}` : ""
  if (item.kind === "limit") return `limit${unsaid}, in ${item.saidBy ? `${await names(item.saidBy)}'s` : "their"} words${span}${item.endsWhen ? `, ends when ${JSON.stringify(item.endsWhen)}` : ""}: "${item.text}" (${by})`
  if (item.kind === "relation") return `${item.text}${item.with ? ` (with ${await names(item.with)})` : ""} (${by})`
  if (item.source === "shared_location") return `shared their location near ${item.place!.lat.toFixed(1)},${item.place!.lon.toFixed(1)}, ${when}`
  return `${item.text}${span} (${by})`
}

function spanDate(at: string, zone = "UTC"): string {
  const date = new Date(at)
  const day = date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: zone })
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", ...(date.getUTCSeconds() ? { second: "2-digit" as const } : {}), timeZone: zone }).toLowerCase().replace(/\s/g, "")
  return `${day} at ${time} ${zone}`
}

async function correctClock(living: LivingStore, about: Subject, text: string, now: Date): Promise<CorrectResult> {
  if (!isTimeZone(text)) return { ok: false, status: "invalid", message: `'${text}' is not an IANA time zone; pass one such as Europe/Dublin` }
  if ("room" in about) {
    let before: ClockCorrection = {}
    await living.updateRoom(about.room, (room) => {
      before = room!.timeZone ? { timeZone: room!.timeZone } : {}
      return { ...room!, timeZone: text }
    })
    return { ok: true, status: "corrected", clock: { before, after: { timeZone: text } } }
  }
  const previous = await living.getRhythm(about.person)
  const next = await living.updateRhythm(about.person, (current) => restate(current, about.person, text, now))
  const pick = (r: PersonRhythm | null): ClockCorrection => (r?.timeZone ? { timeZone: r.timeZone } : {})
  return { ok: true, status: "corrected", clock: { before: pick(previous), after: pick(next) } }
}

async function quoteOf(living: LivingStore, room: string, observationId: string): Promise<string | undefined> {
  return (await living.getRoom(room))?.observations.find((o) => o.id === observationId)?.text
}

export interface ForgetInput {
  about: Subject
  /** One impression; omit to forget everything about the subject. */
  impression?: string
  /** The version read with impression. Required after copies have split the impression. */
  version?: string
  askedBy?: string
  now?: Date
}

export type ForgetResult =
  | { ok: true; status: "forgotten"; impressions: number; observations: number; stays: string }
  | Stale
  | Refusal

/** Forget one impression and the observations behind it, or everything about a person (their impressions and what
 * they said) or a room (its impressions and its log). Their friend record, notes and trust stay. */
export function forget(friends: FriendStore, living: LivingStore, input: ForgetInput): Promise<ForgetResult> {
  return withLivingEdit(living, input.about, () => forgetNow(friends, living, input))
}

async function forgetNow(friends: FriendStore, living: LivingStore, input: ForgetInput): Promise<ForgetResult> {
  const invalid = invalidTarget(input.impression, input.version)
  if (invalid) return invalid
  const now = input.now ?? new Date()
  const edit = await prepareEdit(friends, living, input, now, "forget", input.impression)
  if ("ok" in edit) return edit
  const { current, named, held } = edit
  const doomed = current.filter((item) => !held.includes(item) && (!named || item === named || saysSame(item, named)))
  const doomedIds = new Set(doomed.map((impression) => impression.id))
  const written = await edit.update((list) => list.filter((impression) => !doomedIds.has(impression.id)))
  if (!Array.isArray(written)) return written

  // The observations to drop, by room.
  const drop = new Map<string, Set<string>>()
  const setsLimit = ({ room, observationId }: Evidence) => held.some((limit) => limit.evidence.some((e) => e.room === room && e.observationId === observationId))
  const rooms = await living.listRooms()
  const person = "person" in input.about ? input.about.person : undefined
  const handles = new Set(person ? (await friends.get(person))?.externalIds.map(({ provider, externalId }) => `${provider}:${externalId}`) : [])
  const stayed = new Set<string>()
  const unseen = new Set<string>()
  // What someone else said that settled a follow-up is their own news, so it stays.
  const settledBy = ({ overtakenBy, about }: Impression, { room, observationId }: Evidence) => {
    const from = observationId === overtakenBy ? rooms.find(({ id }) => id === room)?.observations.find((o) => o.id === observationId)?.from : undefined
    return from !== undefined && from !== AGENT && !("person" in about && about.person === from)
  }
  for (const evidence of doomed.flatMap((impression) => impression.evidence.filter((e) => !settledBy(impression, e)))) {
    if (setsLimit(evidence)) continue
    const observation = rooms.find(({ id }) => id === evidence.room)?.observations.find((o) => o.id === evidence.observationId)
    // What came in under a handle may be from whoever had it before, so it stays and the result says so.
    if (observation && handles.has(observation.from)) {
      stayed.add(evidence.room)
      continue
    }
    if (!observation) unseen.add(evidence.observationId)
    drop.set(evidence.room, (drop.get(evidence.room) ?? new Set()).add(evidence.observationId))
  }
  let observations = 0
  let othersRemoved = 0
  const underHandle: string[] = []
  const wholeRoom = !input.impression && "room" in input.about ? input.about.room : undefined
  for (const room of rooms) {
    if (!input.impression || stayed.has(room.id)) {
      for (const handle of new Set(room.observations.map((o) => o.from).filter((from) => handles.has(from)))) underHandle.push(`${JSON.stringify(handle)} in room ${JSON.stringify(room.id)}`)
    }
    const ids = drop.get(room.id)
    const gone = (o: { id: string; from: string }) =>
      room.id === wholeRoom || ids?.has(o.id) === true || (!input.impression && "person" in input.about && o.from === input.about.person)
    const removed = room.observations.filter(gone)
    if (removed.length === 0) continue
    observations += removed.length
    if (person) othersRemoved += removed.filter((o) => o.from !== person && o.from !== AGENT).length
    const removedIds = new Set(removed.map((o) => o.id))
    await scrubEvidence(living, room.id, removedIds)
    /* v8 ignore start -- defensive: the log is only null if the room file is removed between listRooms and this write @preserve */
    await living.updateRoom(room.id, (log) => (log ? { ...log, observations: log.observations.filter((o) => !removedIds.has(o.id)) } : null))
    /* v8 ignore stop @preserve */
  }
  if (!input.impression && "person" in input.about) {
    await living.deleteRhythm(input.about.person)
    // Who they are to other people goes with them.
    const gone = input.about.person
    for (const impression of await living.listImpressions()) {
      if (impression.with !== gone) continue
      await living.updateImpressions(impression.about, (list) => list.filter((item) => item.id !== impression.id))
    }
  }
  for (const [room, ids] of drop) await living.noteForgotten?.({ room, observations: [...ids] })
  if (!input.impression) {
    const keepsLimits = input.askedBy !== undefined && (await resolveParty(friends, input.askedBy)) !== AGENT
    await living.noteForgotten?.({ about: input.about, at: now.toISOString(), keepsLimits })
  }
  emitNervesEvent({ component: "friends", event: "friends.forgotten", message: "forgot impressions", meta: { impressions: doomed.length, observations } })
  return {
    ok: true,
    status: "forgotten",
    impressions: doomed.length,
    observations,
    stays: "person" in input.about ? "their friend record, notes and trust" + (input.impression ? "" : "; their time zone and rhythm are forgotten too; other people's messages, including any that name them, may remain") + (!input.impression && held.length > 0 ? `; and limits someone else set: ${held.length}; ${stays(held)}` : "") + (underHandle.length > 0 ? `; and messages this copy keeps under a handle, which may be from whoever had it before: ${underHandle.join(", ")}. To remove them, decide it yourself and call forget with that room and no askedBy: it removes everyone's messages there and what you think of the room, and keeps what you think of its people` : "") + (unseen.size > 0 ? `; messages behind these impressions that this copy's log no longer has, so their sender is unknown: ${unseen.size}, and other copies drop them too` : "") + (othersRemoved ? `; other people's messages behind these impressions were removed too: ${othersRemoved}` : "") : "the room's members and their friend records",
  }
}

/** Other impressions that quoted a forgotten observation lose that evidence too. */
async function scrubEvidence(living: LivingStore, room: string, removed: ReadonlySet<string>): Promise<void> {
  for (const impression of await living.listImpressions()) {
    if (!impression.evidence.some((e) => e.room === room && removed.has(e.observationId))) continue
    await living.updateImpressions(impression.about, (list) =>
      list.map((item) => (item.id === impression.id ? { ...item, evidence: item.evidence.filter((e) => !(e.room === room && removed.has(e.observationId))) } : item)),
    )
  }
}
