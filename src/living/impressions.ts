// What the agent thinks of a person or a room, and the person's say over it: ask ("what do you think of me?" and why),
// correct ("that's wrong, I actually...") and forget ("forget that" / "forget everything about me").
// None of this touches trust: a friend record is only ever read here.
import { randomUUID } from "node:crypto"

import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { bandOf, confirm, startStrength, strengthAt } from "./math"
import { resolveParty } from "./observe"
import { isTimeZone, parseHourSpan } from "./clock"
import { restate } from "./person-rhythm"
import type { LivingStore } from "./store"
import type { PersonRhythm, Evidence, Impression, ImpressionBasis, ImpressionKind, StrengthBand, Subject } from "./types"
import { AGENT, EVIDENCE_LIMIT } from "./types"

export interface ImpressionView {
  id: string
  kind: ImpressionKind
  text: string
  basis: ImpressionBasis
  band: StrengthBand
  strength: number
  confirmations: number
  lastConfirmedAt: string
  dueAt?: string
  /** Why: the observations it came from, with a short quote. */
  why: Evidence[]
}

export type Refusal = { ok: false; status: "invalid" | "not_found" | "refused"; message: string }

const KINDS: ReadonlySet<string> = new Set<ImpressionKind>(["trait", "preference", "norm", "matters", "follow_up"])

export function isImpressionKind(value: unknown): value is ImpressionKind {
  return typeof value === "string" && KINDS.has(value)
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

export function view(impression: Impression, now: Date): ImpressionView {
  const strength = strengthAt(impression, now)
  return {
    id: impression.id,
    kind: impression.kind,
    text: impression.text,
    basis: impression.basis,
    band: bandOf(strength),
    strength: round(strength),
    confirmations: impression.confirmations,
    lastConfirmedAt: impression.lastConfirmedAt,
    ...(impression.dueAt ? { dueAt: impression.dueAt } : {}),
    why: impression.evidence,
  }
}

/** Live impressions about a subject, strongest first: faded ones and done follow-ups are left out. Stated
 * relationship preferences on the friend record (`set_preference`) appear as stated lines, so there is one picture. */
export async function liveImpressions(friends: FriendStore, living: LivingStore, subject: Subject, now: Date): Promise<ImpressionView[]> {
  const views = (await living.getImpressions(subject))
    .filter((impression) => !impression.doneAt)
    .map((impression) => view(impression, now))
    .filter((item) => item.band !== "faded")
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
        why: [{ room: "relationship policy", observationId: preference.source, at: friend!.updatedAt }],
      })
    }
  }
  return views.sort((a, b) => b.strength - a.strength)
}

/** Who may see or change what the agent thinks of a subject: the agent itself, the person themselves, or for a room,
 * someone who has been in it. Anyone else is refused. */
async function mayAccess(friends: FriendStore, living: LivingStore, subject: Subject, askedBy: string | undefined): Promise<Refusal | null> {
  if (askedBy === undefined) return null
  const asker = await resolveParty(friends, askedBy)
  if (asker === AGENT) return null
  if ("person" in subject) {
    if (asker === subject.person) return null
    return { ok: false, status: "refused", message: "what the agent thinks of someone is theirs to ask about: only that person can see or change it" }
  }
  const room = await living.getRoom(subject.room)
  if (room?.observations.some((o) => o.from === asker)) return null
  return { ok: false, status: "refused", message: "only someone who has been in this room can see or change what the agent thinks of it" }
}

async function checkSubject(friends: FriendStore, living: LivingStore, subject: Subject): Promise<Refusal | null> {
  if ("person" in subject) {
    if (await friends.get(subject.person)) return null
    return { ok: false, status: "not_found", message: `no friend record has id '${subject.person}'; call list_friends or resolve_party to find them` }
  }
  if (await living.getRoom(subject.room)) return null
  return { ok: false, status: "not_found", message: `no room '${subject.room}' has been observed; call observe with its events first` }
}

export async function askImpressions(
  friends: FriendStore,
  living: LivingStore,
  input: { about: Subject; askedBy?: string; now?: Date },
): Promise<{ ok: true; about: Subject; impressions: ImpressionView[]; summary: string } | Refusal> {
  const refusal = (await checkSubject(friends, living, input.about)) ?? (await mayAccess(friends, living, input.about, input.askedBy))
  if (refusal) return refusal
  const impressions = await liveImpressions(friends, living, input.about, input.now ?? new Date())
  const summary =
    impressions.length === 0
      ? "No impressions yet."
      : impressions.map((item) => `${item.band}${item.basis === "stated" ? ", said outright" : ""}: ${item.text}`).join("\n")
  return { ok: true, about: input.about, impressions, summary }
}

function sameText(a: string, b: string): boolean {
  const normal = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
  return normal(a) === normal(b)
}

export function newImpression(input: {
  about: Subject
  kind: ImpressionKind
  text: string
  basis: ImpressionBasis
  evidence: Evidence[]
  dueAt?: string
  now: Date
}): Impression {
  return {
    id: `i-${randomUUID()}`,
    about: input.about,
    kind: input.kind,
    text: input.text,
    basis: input.basis,
    strength: startStrength(input.basis),
    confirmations: 0,
    formedAt: input.now.toISOString(),
    lastConfirmedAt: input.now.toISOString(),
    ...(input.dueAt ? { dueAt: input.dueAt } : {}),
    evidence: input.evidence.slice(-EVIDENCE_LIMIT),
  }
}

/** What a correction can be about: an impression's kind, or their clock (`time_zone`: an IANA zone such as
 * Europe/Lisbon; `quiet_hours`: local hours such as 22-7). */
export type CorrectKind = ImpressionKind | "time_zone" | "quiet_hours"

export interface CorrectInput {
  about: Subject
  /** The person's own words: what is true. */
  text: string
  kind?: CorrectKind
  /** The impression this replaces, when they are correcting one. */
  replaces?: string
  askedBy?: string
  /** Where they said it, so the stated impression can say why. */
  evidence?: { room: string; observationId: string }
  now?: Date
}

export interface ClockCorrection {
  timeZone?: string
  quietHours?: { start: number; end: number }
}

export type CorrectResult =
  | { ok: true; status: "corrected" | "confirmed" | "added"; before?: ImpressionView; after: ImpressionView }
  | { ok: true; status: "corrected"; clock: { before: ClockCorrection; after: ClockCorrection } }
  | Refusal

/** The person's own words become a stated impression: strong, and slow to fade. The impression it replaces goes. */
export async function correctImpression(friends: FriendStore, living: LivingStore, input: CorrectInput): Promise<CorrectResult> {
  const text = typeof input.text === "string" ? input.text.trim() : ""
  if (text === "") return { ok: false, status: "invalid", message: "text is required: what is true, in their words" }
  if (input.kind !== undefined && !isImpressionKind(input.kind) && input.kind !== "time_zone" && input.kind !== "quiet_hours") {
    return { ok: false, status: "invalid", message: "kind must be trait, preference, norm, matters, follow_up, time_zone or quiet_hours" }
  }
  const refusal = (await checkSubject(friends, living, input.about)) ?? (await mayAccess(friends, living, input.about, input.askedBy))
  if (refusal) return refusal
  const now = input.now ?? new Date()
  if (input.kind === "time_zone" || input.kind === "quiet_hours") return correctClock(living, input.about, input.kind, text, now)
  const current = await living.getImpressions(input.about)
  const replaced = input.replaces ? current.find((impression) => impression.id === input.replaces) : undefined
  if (input.replaces && !replaced) return { ok: false, status: "not_found", message: `no impression '${input.replaces}' about this subject; call impressions to see their ids` }

  const quote = input.evidence ? await quoteOf(living, input.evidence.room, input.evidence.observationId) : undefined
  const evidence: Evidence[] = input.evidence ? [{ ...input.evidence, at: now.toISOString(), ...(quote ? { quote } : {}) }] : []
  const same = current.find((impression) => impression !== replaced && sameText(impression.text, text))
  let after: Impression
  let status: "corrected" | "confirmed" | "added"
  if (same) {
    after = { ...confirm(same, "stated", now), evidence: [...same.evidence, ...evidence].slice(-EVIDENCE_LIMIT) }
    status = replaced ? "corrected" : "confirmed"
  } else {
    after = newImpression({ about: input.about, kind: input.kind ?? replaced?.kind ?? "trait", text, basis: "stated", evidence, now })
    status = replaced ? "corrected" : "added"
  }
  await living.updateImpressions(input.about, (list) => [
    ...list.filter((impression) => impression.id !== replaced?.id && impression.id !== after.id),
    after,
  ])
  emitNervesEvent({ component: "friends", event: "friends.impression_corrected", message: "corrected an impression", meta: { status } })
  return { ok: true, status, ...(replaced ? { before: view(replaced, now) } : {}), after: view(after, now) }
}

async function correctClock(living: LivingStore, about: Subject, kind: "time_zone" | "quiet_hours", text: string, now: Date): Promise<CorrectResult> {
  const said: ClockCorrection = {}
  if (kind === "time_zone") {
    if (!isTimeZone(text)) return { ok: false, status: "invalid", message: `'${text}' is not an IANA time zone; pass one such as Europe/Lisbon` }
    said.timeZone = text
  } else {
    const span = parseHourSpan(text)
    if (!span) return { ok: false, status: "invalid", message: `'${text}' is not a span of local hours; pass one such as 22-7` }
    if ("room" in about) return { ok: false, status: "invalid", message: "quiet_hours is about a person; a room's quiet hours come from its members" }
    said.quietHours = span
  }
  if ("room" in about) {
    let before: ClockCorrection = {}
    await living.updateRoom(about.room, (room) => {
      before = room!.timeZone ? { timeZone: room!.timeZone } : {}
      return { ...room!, timeZone: said.timeZone }
    })
    return { ok: true, status: "corrected", clock: { before, after: said } }
  }
  const previous = await living.getRhythm(about.person)
  const next = await living.updateRhythm(about.person, (current) => restate(current, about.person, said, now))
  const pick = (r: PersonRhythm | null): ClockCorrection => ({
    ...(r?.timeZone ? { timeZone: r.timeZone } : {}),
    ...(r?.quietHours ? { quietHours: r.quietHours } : {}),
  })
  return { ok: true, status: "corrected", clock: { before: pick(previous), after: pick(next) } }
}

async function quoteOf(living: LivingStore, room: string, observationId: string): Promise<string | undefined> {
  return (await living.getRoom(room))?.observations.find((o) => o.id === observationId)?.text
}

export interface ForgetInput {
  about: Subject
  /** One impression; omit to forget everything about the subject. */
  impression?: string
  askedBy?: string
}

export type ForgetResult =
  | { ok: true; status: "forgotten"; impressions: number; observations: number; stays: string }
  | Refusal

/** Forget one impression and the observations behind it, or everything about a person (their impressions and what
 * they said) or a room (its impressions and its log). Their friend record, notes and trust stay. */
export async function forget(friends: FriendStore, living: LivingStore, input: ForgetInput): Promise<ForgetResult> {
  const refusal = await mayAccess(friends, living, input.about, input.askedBy)
  if (refusal) return refusal
  const current = await living.getImpressions(input.about)
  const doomed = input.impression ? current.filter((impression) => impression.id === input.impression) : current
  if (input.impression && doomed.length === 0) return { ok: false, status: "not_found", message: `no impression '${input.impression}' about this subject; call impressions to see their ids` }

  // The observations to drop, by room.
  const drop = new Map<string, Set<string>>()
  for (const evidence of doomed.flatMap((impression) => impression.evidence)) {
    drop.set(evidence.room, (drop.get(evidence.room) ?? new Set()).add(evidence.observationId))
  }
  let observations = 0
  const wholeRoom = !input.impression && "room" in input.about ? input.about.room : undefined
  for (const room of await living.listRooms()) {
    const ids = drop.get(room.id)
    const gone = (o: { id: string; from: string }) =>
      room.id === wholeRoom || ids?.has(o.id) === true || (!input.impression && "person" in input.about && o.from === input.about.person)
    const removed = room.observations.filter(gone)
    if (removed.length === 0) continue
    observations += removed.length
    const removedIds = new Set(removed.map((o) => o.id))
    /* v8 ignore start -- defensive: the log is only null if the room file is removed between listRooms and this write @preserve */
    await living.updateRoom(room.id, (log) => (log ? { ...log, observations: log.observations.filter((o) => !removedIds.has(o.id)) } : null))
    /* v8 ignore stop @preserve */
    await scrubEvidence(living, room.id, removedIds)
  }
  if (!input.impression && "person" in input.about) await living.deleteRhythm(input.about.person)
  const doomedIds = new Set(doomed.map((impression) => impression.id))
  await living.updateImpressions(input.about, (list) => list.filter((impression) => !doomedIds.has(impression.id)))
  emitNervesEvent({ component: "friends", event: "friends.forgotten", message: "forgot impressions", meta: { impressions: doomed.length, observations } })
  return {
    ok: true,
    status: "forgotten",
    impressions: doomed.length,
    observations,
    stays: "person" in input.about ? "their friend record, notes and trust" + (input.impression ? "" : "; their time zone and rhythm are forgotten too") : "the room's members and their friend records",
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
