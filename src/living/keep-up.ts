// keep_up — keeping friends. Who the agent has drifted from, judged against each person's own usual rhythm (someone
// it hears from daily is missed sooner than someone it hears from monthly); follow-ups on things people shared that are
// due; and what matters to the people it is drifting from, so reaching out has something real in it. The limits that hold
// for someone stand beside both: a follow-up says to do something, and may be older than the limit that rules it out.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { describeImpression, liveImpressions, nameLookup, promised, thenEvery, view, zoneOf } from "./impressions"
import { dueZone } from "./room-clock"
import type { ImpressionView } from "./impressions"
import { bandOf, comingTime, dueDay, followUpPastDue, limitHolds, strengthAt } from "./math"
import type { LivingStore } from "./store"
import { subjectKey } from "./store"
import type { Impression, Subject } from "./types"
import { AGENT } from "./types"
import { namesFriend } from "./whereabouts"
import { endOfDay } from "./clock"

const DAY_MS = 24 * 60 * 60 * 1000
/** Fewer days of contact than this and there is no rhythm to drift from yet. */
const MIN_CONTACT_DAYS = 3
/** Silence counts as drift once it runs this many times their usual gap... */
const DRIFT_FACTOR = 3
/** ...and at least this many days. */
const MIN_DRIFT_DAYS = 7
/** Follow-ups due within this many days are listed. */
const FOLLOW_UP_HORIZON_DAYS = 2

/** A limit to keep to, and who or what it is about. */
export type HeldLimit = Omit<ImpressionView, "text" | "why"> & Pick<Impression, "about"> & { why: Omit<ImpressionView["why"][number], "quote">[] }

export interface Drifting {
  friendId: string
  name: string
  lastContactAt: string
  usualGapDays: number
  silentDays: number
  matters: ImpressionView[]
  /** The limits set about them, now or to come. */
  limitIds: string[]
}

export interface FollowUp {
  id: string
  friendId?: string
  room?: string
  name: string
  text: string
  dueAt?: string
  everyDays?: number
  /** You said you would. */
  promised?: true
  /** The limits to keep to: about this person or room, anyone it names, and anyone in the room. */
  limitIds: string[]
}

export interface KeepUp {
  ok: true
  drifting: Drifting[]
  followUps: FollowUp[]
  limits: HeldLimit[]
  history: {
    followUps: ClosedFollowUp[]
    limits: ClosedLimit[]
  }
  text: string
}

export interface ClosedFollowUp {
  id: string
  name: string
  text: string
  closedAt: string
  reason: "past_due" | "followed_up" | "overtaken" | "ruled_out"
  dueAt?: string
  limitId?: string
}

export interface ClosedLimit {
  id: string
  name: string
  text: string
  closedAt: string
  evidence: Impression["evidence"]
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

function nextFollowUpDue(impression: Impression, now: Date, zone: string): string | undefined {
  if (!impression.dueAt || !impression.everyDays) return impression.dueAt
  const next = comingTime({ dueAt: impression.dueAt, everyDays: impression.everyDays }, now, zone)
  if (next.endsWith("T00:00:00.000Z") || Date.parse(next) > now.getTime()) return next
  const interval = impression.everyDays * DAY_MS
  return new Date(Date.parse(next) + (Math.floor((now.getTime() - Date.parse(next)) / interval) + 1) * interval).toISOString()
}

export async function keepUp(friends: FriendStore, living: LivingStore, input: { now?: Date } = {}): Promise<KeepUp> {
  const now = input.now ?? new Date()
  const rooms = await living.listRooms()

  const all = await living.listImpressions()
  const pastDue = new Map<string, string>()
  for (const impression of all) {
    if (impression.kind !== "follow_up" || !impression.dueAt || impression.everyDays || impression.saidBy === AGENT) continue
    const zone = (await dueZone(friends, living, impression.about, impression.saidBy)) ?? "UTC"
    if (impression.doneAt) {
      const deadline = impression.dueAt.endsWith("T00:00:00.000Z") ? endOfDay(dueDay(impression.dueAt, zone), zone) : impression.dueAt
      if (!impression.ruledOutBy && !impression.overtakenBy && impression.doneAt === deadline) pastDue.set(impression.id, deadline)
      continue
    }
    if (!followUpPastDue(impression, now, zone)) continue
    const dueAt = impression.dueAt
    const closedAt = dueAt.endsWith("T00:00:00.000Z") ? endOfDay(dueDay(dueAt, zone), zone) : dueAt
    pastDue.set(impression.id, closedAt)
  }
  const dueBySubject = new Map<string, { about: Subject; ids: Set<string> }>()
  for (const impression of all) {
    if (!pastDue.has(impression.id)) continue
    const key = subjectKey(impression.about)
    const group = dueBySubject.get(key) ?? { about: impression.about, ids: new Set<string>() }
    group.ids.add(impression.id)
    dueBySubject.set(key, group)
  }
  for (const { about, ids } of dueBySubject.values()) {
    await living.updateImpressions(about, (items) => items.map((item) => {
      const closedAt = pastDue.get(item.id)
      return closedAt && ids.has(item.id) && !item.doneAt ? { ...item, doneAt: closedAt } : item
    }))
  }
  const held = all.filter((impression) => limitHolds(impression, now))
  const everyone = (await friends.listAll?.()) ?? []
  const nameOf = await nameLookup(friends)
  const limits = new Map<string, HeldLimit>()
  /** The limits about a person or room, anyone the text names, and anyone seen in that room or linked to it. */
  const limitsFor = (about: Subject, text = ""): string[] => {
    const room = "room" in about ? about.room : undefined
    const seen = "room" in about ? rooms.filter((log) => log.id === room).flatMap((log) => log.observations.flatMap((o) => [o.from, ...(o.to ?? [])])) : [about.person]
    const others = everyone.filter((friend) => namesFriend(text, friend) || friend.externalIds.some((ext) => ext.externalId === room))
    const people = new Set([...seen, ...others.map((friend) => friend.id)])
    return held.filter((limit) => ("person" in limit.about ? people.has(limit.about.person) : subjectKey(limit.about) === subjectKey(about))).map((limit) => {
      if (!limits.has(limit.id)) {
        const shown = view(limit, now)
        const { text: _text, why, ...details } = shown
        limits.set(limit.id, { ...details, about: limit.about, why: why.map(({ room, observationId, at }) => ({ room, observationId, at })) })
      }
      return limit.id
    })
  }

  // The days each person was heard from, across every room.
  const days = new Map<string, Set<number>>()
  const last = new Map<string, string>()
  for (const room of rooms) {
    for (const o of room.observations) {
      if (o.type !== "message" || o.from === AGENT) continue
      days.set(o.from, (days.get(o.from) ?? new Set()).add(Math.floor(Date.parse(o.at) / DAY_MS)))
      if ((last.get(o.from) ?? "") < o.at) last.set(o.from, o.at)
    }
  }

  const drifting: Drifting[] = []
  for (const [party, seen] of days) {
    if (seen.size < MIN_CONTACT_DAYS) continue
    const friend = await friends.get(party)
    if (!friend) continue
    const sorted = [...seen].sort((a, b) => a - b)
    const usualGapDays = median(sorted.slice(1).map((day, i) => day - sorted[i]))
    const silentDays = Math.floor((now.getTime() - Date.parse(last.get(party)!)) / DAY_MS)
    if (silentDays < Math.max(DRIFT_FACTOR * usualGapDays, MIN_DRIFT_DAYS)) continue
    const matters = (await liveImpressions(friends, living, { person: party }, now)).filter((v) => v.kind === "matters").slice(0, 3)
    drifting.push({ friendId: party, name: friend.name, lastContactAt: last.get(party)!, usualGapDays, silentDays, matters, limitIds: limitsFor({ person: party }) })
  }
  drifting.sort((a, b) => b.silentDays / b.usualGapDays - a.silentDays / a.usualGapDays)

  const horizon = now.getTime() + FOLLOW_UP_HORIZON_DAYS * DAY_MS
  const followUps: FollowUp[] = []
  const dueDays = new Map<string, string>()
  for (const impression of all) {
    if (impression.kind !== "follow_up" || impression.doneAt || pastDue.has(impression.id)) continue
    const dueZoneFor = (await dueZone(friends, living, impression.about, impression.saidBy)) ?? "UTC"
    const dueAt = nextFollowUpDue(impression, now, dueZoneFor)
    if (dueAt && Date.parse(dueAt) > horizon) continue
    if (bandOf(strengthAt(impression, now)) === "faded") continue
    const friendId = "person" in impression.about ? impression.about.person : undefined
    const room = "room" in impression.about ? impression.about.room : undefined
    const name = friendId ? ((await friends.get(friendId))?.name ?? friendId) : ((await living.getRoom(room!))?.name ?? room!)
    if (dueAt) dueDays.set(impression.id, dueDay(dueAt, dueZoneFor))
    followUps.push({ id: impression.id, ...(friendId ? { friendId } : { room }), name, text: impression.text, ...(dueAt ? { dueAt } : {}), ...(impression.everyDays ? { everyDays: impression.everyDays } : {}), ...(promised(impression) ? { promised: true as const } : {}), limitIds: limitsFor(impression.about, impression.text) })
  }
  // Dated follow-ups first, soonest first; undated after them.
  followUps.sort((a, b) => (a.dueAt ?? "\uffff").localeCompare(b.dueAt ?? "\uffff"))

  const text: string[] = []
  for (const d of drifting) {
    text.push(`${d.name}: quiet for ${d.silentDays} days (usually every ${d.usualGapDays}).${d.matters.length > 0 ? ` What matters to them: ${d.matters.map((m) => m.text).join("; ")}.` : ""}${d.limitIds.length ? ` Keep to limits ${d.limitIds.join(", ")}.` : ""}`)
  }
  for (const f of followUps) text.push(`${f.promised ? "You promised" : "Follow up with"} ${f.name}${f.dueAt ? ` by ${dueDays.get(f.id)}` : ""}${thenEvery(f.everyDays)}: ${f.text} (impressionId ${f.id}${f.limitIds.length > 0 ? `; keep to limits ${f.limitIds.join(", ")}` : ""})`)
  if (followUps.length > 0) text.push("When done, observe followed_up with the impressionId; or overtaken with it and replyTo or text saying why when settled some other way; or ruled_out with it and the limitId when a limit doesn't allow it.")
  for (const limit of held.filter((item) => limits.has(item.id))) {
    const who = "person" in limit.about ? await nameOf(limit.about.person) : "the room"
    text.push(`  Keep to this about ${who}: ${await describeImpression(view(limit, now), nameOf, now, await zoneOf(living, limit.about, limit.saidBy))}.${limit.secret === false || ("person" in limit.about && limit.saidBy === limit.about.person) ? "" : ` Never let ${who} know it, or that there is one.`} (limitId ${limit.id})`)
  }
  if (text.length === 0) text.push("Nobody has drifted and no follow-ups are due.")

  const historyFollowUps: ClosedFollowUp[] = []
  const historyLimits: ClosedLimit[] = []
  for (const impression of all) {
    if (impression.kind === "follow_up" && (impression.doneAt || pastDue.has(impression.id))) {
      const friendId = "person" in impression.about ? impression.about.person : undefined
      const room = "room" in impression.about ? impression.about.room : undefined
      const name = friendId ? ((await friends.get(friendId))?.name ?? friendId) : ((await living.getRoom(room!))?.name ?? room!)
      const closedAt = pastDue.get(impression.id) ?? impression.doneAt!
      historyFollowUps.push({
        id: impression.id,
        name,
        text: impression.text,
        closedAt,
        reason: pastDue.has(impression.id) ? "past_due" : impression.overtakenBy ? "overtaken" : impression.ruledOutBy ? "ruled_out" : "followed_up",
        ...(impression.dueAt ? { dueAt: impression.dueAt } : {}),
        ...(impression.ruledOutBy ? { limitId: impression.ruledOutBy } : {}),
      })
    }
    if (impression.kind === "limit" && !limitHolds(impression, now) && (impression.over || (impression.validUntil && Date.parse(impression.validUntil) <= now.getTime()))) {
      const who = "person" in impression.about ? await nameOf(impression.about.person) : (await living.getRoom(impression.about.room))?.name ?? "the room"
      historyLimits.push({ id: impression.id, name: who, text: impression.text, closedAt: impression.over ?? impression.validUntil!, evidence: impression.evidence })
    }
  }

  emitNervesEvent({ component: "friends", event: "friends.kept_up", message: "checked who to keep up with", meta: { drifting: drifting.length, followUps: followUps.length } })
  return { ok: true, drifting, followUps, limits: [...limits.values()], history: { followUps: historyFollowUps, limits: historyLimits }, text: text.join("\n") }
}
