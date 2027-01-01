// keep_up — keeping friends. Who the agent has drifted from, judged against each person's own usual rhythm (someone
// it hears from daily is missed sooner than someone it hears from monthly); follow-ups on things people shared that are
// due; and what matters to the people it is drifting from, so reaching out has something real in it. The limits that hold
// for someone stand beside both: a follow-up says to do something, and may be older than the limit that rules it out.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { describeImpression, liveImpressions, nameLookup, promised, thenEvery, view, zoneOf } from "./impressions"
import { dueZone } from "./room-clock"
import type { ImpressionView } from "./impressions"
import { bandOf, closedLately, dueDay, lapsed, limitHolds, LIVING_MATH, repeatTime, strengthAt } from "./math"
import type { LivingStore } from "./store"
import { subjectKey } from "./store"
import type { Impression, Subject } from "./types"
import { AGENT } from "./types"
import { namesFriend } from "./whereabouts"

const DAY_MS = 24 * 60 * 60 * 1000
/** Fewer days of contact than this and there is no rhythm to drift from yet. */
const MIN_CONTACT_DAYS = 3
/** Silence counts as drift once it runs this many times their usual gap... */
const DRIFT_FACTOR = 3
/** ...and at least this many days. */
const MIN_DRIFT_DAYS = 7
/** Follow-ups due within this many days are listed. */
const FOLLOW_UP_HORIZON_DAYS = 2
/** How many follow-ups, and how many closed ones, an answer has unless all are asked for. */
const SHOWN = 20
/** The places promises, dated follow-ups and undated ones each get before what is left goes round, so none crowds out another. */
const PLACES = [8, 7, 5]

/** A limit to keep to, and who or what it is about. */
export type HeldLimit = Omit<ImpressionView, "text" | "endsWhen" | "why"> & Pick<Impression, "about"> & { why: Omit<ImpressionView["why"][number], "quote">[] }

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
  /** Promises first, then dated ones, soonest first, then undated ones, last heard of first. */
  followUps: FollowUp[]
  /** How many more follow-ups are open than this answer shows. */
  moreFollowUps?: number
  limits: HeldLimit[]
  /** What closed lately, newest first; only when asked for. */
  closed?: Closed[]
  /** How many more closed lately than this answer shows. */
  moreClosed?: number
  text: string
}

export interface Closed {
  id: string
  name: string
  text: string
  closedAt: string
  /** `lapsed`: its moment went by and nobody followed up. `ended`: a limit that is over. */
  how: "followed_up" | "overtaken" | "ruled_out" | "lapsed" | "ended"
  /** Who set a limit. */
  saidBy?: string
  /** Whoever it is about mustn't know there was one, even now it is over. */
  secret?: true
}

const HOW: Record<Closed["how"], string> = {
  followed_up: "followed up",
  overtaken: "settled another way",
  ruled_out: "a limit ruled it out",
  lapsed: "its time went by",
  ended: "limit over",
}

/** Whether a limit is kept from whoever it is about. */
function keptFrom(limit: Pick<Impression, "about" | "saidBy" | "secret">): boolean {
  return limit.secret !== false && !("person" in limit.about && limit.saidBy === limit.about.person)
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

export async function keepUp(friends: FriendStore, living: LivingStore, input: { now?: Date; closed?: boolean; all?: boolean } = {}): Promise<KeepUp> {
  const now = input.now ?? new Date()
  const rooms = await living.listRooms()

  const all = await living.listImpressions()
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
        const { text: _text, endsWhen: _endsWhen, why, ...details } = shown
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
  const open: { impression: Impression; dueAt?: string; zone?: string }[] = []
  const dueDays = new Map<string, string>()
  for (const impression of all) {
    if (impression.kind !== "follow_up" || impression.doneAt || lapsed(impression, now)) continue
    const zone = impression.dueAt ? await dueZone(friends, living, impression.about, impression.saidBy) : undefined
    // One that repeats moves on to its next time; a promise stays on the day it was missed.
    const dueAt = impression.dueAt && impression.everyDays && !promised(impression) ? repeatTime({ dueAt: impression.dueAt, everyDays: impression.everyDays }, now, zone) : impression.dueAt
    if (dueAt && Date.parse(dueAt) > horizon) continue
    if (bandOf(strengthAt(impression, now)) === "faded") continue
    open.push({ impression, dueAt, zone })
  }
  const rank = ({ impression, dueAt }: (typeof open)[number]): number => (promised(impression) ? 0 : dueAt ? 1 : 2)
  open.sort((a, b) => rank(a) - rank(b) || (a.dueAt ?? "\uffff").localeCompare(b.dueAt ?? "\uffff") || b.impression.lastConfirmedAt.localeCompare(a.impression.lastConfirmedAt))
  const groups = PLACES.map((_, kind) => open.filter((item) => rank(item) === kind))
  const first = new Set([...groups.flatMap((group, kind) => group.slice(0, PLACES[kind])), ...groups.flatMap((group, kind) => group.slice(PLACES[kind]))].slice(0, SHOWN))
  const shown = input.all ? open : open.filter((item) => first.has(item))
  const moreFollowUps = open.length - shown.length
  const followUps: FollowUp[] = []
  for (const { impression, dueAt, zone } of shown) {
    const friendId = "person" in impression.about ? impression.about.person : undefined
    const room = "room" in impression.about ? impression.about.room : undefined
    const name = friendId ? ((await friends.get(friendId))?.name ?? friendId) : ((await living.getRoom(room!))?.name ?? room!)
    if (dueAt) dueDays.set(impression.id, dueDay(dueAt, zone))
    followUps.push({ id: impression.id, ...(friendId ? { friendId } : { room }), name, text: impression.text, ...(dueAt ? { dueAt } : {}), ...(impression.everyDays ? { everyDays: impression.everyDays } : {}), ...(promised(impression) ? { promised: true as const } : {}), limitIds: limitsFor(impression.about, impression.text) })
  }

  const text: string[] = []
  for (const d of drifting) {
    text.push(`${d.name}: quiet for ${d.silentDays} days (usually every ${d.usualGapDays}).${d.matters.length > 0 ? ` What matters to them: ${d.matters.map((m) => m.text).join("; ")}.` : ""}${d.limitIds.length ? ` Keep to limits ${d.limitIds.join(", ")}.` : ""}`)
  }
  for (const f of followUps) text.push(`${f.promised ? "You promised" : "Follow up with"} ${f.name}${f.dueAt ? ` by ${dueDays.get(f.id)}` : ""}${thenEvery(f.everyDays)}: ${f.text} (impressionId ${f.id}${f.limitIds.length > 0 ? `; keep to limits ${f.limitIds.join(", ")}` : ""})`)
  if (followUps.length > 0) text.push("When done, observe followed_up with the impressionId; or overtaken with it and replyTo or text saying why when settled some other way; or ruled_out with it and the limitId when a limit doesn't allow it.")
  if (moreFollowUps > 0) text.push(`${moreFollowUps} more follow-up${moreFollowUps === 1 ? " is" : "s are"} open. Closing these brings up the next; keep_up with all true lists every one.`)
  for (const limit of held.filter((item) => limits.has(item.id))) {
    const who = "person" in limit.about ? await nameOf(limit.about.person) : "the room"
    text.push(`  Keep to this about ${who}: ${await describeImpression(view(limit, now), nameOf, now, await zoneOf(living, limit.about, limit.saidBy))}.${!keptFrom(limit) ? "" : ` Never let ${who} know it, or that there is one.`} (limitId ${limit.id})`)
  }
  if (text.length === 0) text.push("Nobody has drifted and no follow-ups are due.")

  const closed: Closed[] = []
  for (const impression of all) {
    const closedAt = closedLately(impression, now)
    if (!closedAt) continue
    const name = "person" in impression.about ? await nameOf(impression.about.person) : ((await living.getRoom(impression.about.room))?.name ?? impression.about.room)
    const how = impression.kind === "limit" ? "ended" : !impression.doneAt ? "lapsed" : impression.overtakenBy ? "overtaken" : impression.ruledOutBy ? "ruled_out" : "followed_up"
    closed.push({ id: impression.id, name, text: impression.text, closedAt, how, ...(how === "ended" ? { ...(impression.saidBy ? { saidBy: impression.saidBy } : {}), ...(keptFrom(impression) ? { secret: true as const } : {}) } : {}) })
  }
  closed.sort((a, b) => b.closedAt.localeCompare(a.closedAt))
  const missed = closed.filter((item) => item.how === "lapsed").length
  const listed = input.all ? closed : closed.slice(0, SHOWN)
  const moreClosed = closed.length - listed.length
  if (input.closed) {
    text.push(closed.length > 0 ? `Closed in the last ${LIVING_MATH.closedDays} days:` : `Nothing closed in the last ${LIVING_MATH.closedDays} days.`)
    for (const c of listed) text.push(`  ${c.name}, ${c.closedAt.slice(0, 10)}, ${HOW[c.how]}: ${c.text}${c.saidBy ? `, set by ${await nameOf(c.saidBy)}` : ""}${c.secret ? `. It no longer holds, but never let ${c.name} know there was one` : ""} (${c.how === "ended" ? "limitId" : "impressionId"} ${c.id})`)
    if (moreClosed > 0) text.push(`${moreClosed} more closed; keep_up with closed and all true lists every one.`)
  } else if (missed > 0) text.push(`${missed} follow-up${missed === 1 ? "" : "s"} left this list in the last ${LIVING_MATH.closedDays} days because ${missed === 1 ? "its" : "their"} time went by; keep_up with closed ${closed.length > SHOWN ? "and all " : ""}true shows ${missed === 1 ? "it" : "them"}.`)

  emitNervesEvent({ component: "friends", event: "friends.kept_up", message: "checked who to keep up with", meta: { drifting: drifting.length, followUps: followUps.length } })
  return { ok: true, drifting, followUps, ...(moreFollowUps > 0 ? { moreFollowUps } : {}), limits: [...limits.values()], ...(input.closed ? { closed: listed, ...(moreClosed > 0 ? { moreClosed } : {}) } : {}), text: text.join("\n") }
}
