// keep_up — keeping friends. Who the agent has drifted from, judged against each person's own usual rhythm (someone
// it hears from daily is missed sooner than someone it hears from monthly); follow-ups on things people shared that are
// due; and what matters to the people it is drifting from, so reaching out has something real in it.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { liveImpressions } from "./impressions"
import type { ImpressionView } from "./impressions"
import { bandOf, strengthAt } from "./math"
import type { LivingStore } from "./store"
import { AGENT } from "./types"

const DAY_MS = 24 * 60 * 60 * 1000
/** Fewer days of contact than this and there is no rhythm to drift from yet. */
const MIN_CONTACT_DAYS = 3
/** Silence counts as drift once it runs this many times their usual gap... */
const DRIFT_FACTOR = 3
/** ...and at least this many days. */
const MIN_DRIFT_DAYS = 7
/** Follow-ups due within this many days are listed. */
const FOLLOW_UP_HORIZON_DAYS = 2

export interface Drifting {
  friendId: string
  name: string
  lastContactAt: string
  usualGapDays: number
  silentDays: number
  matters: ImpressionView[]
}

export interface FollowUp {
  id: string
  friendId?: string
  room?: string
  name: string
  text: string
  dueAt?: string
}

export interface KeepUp {
  ok: true
  drifting: Drifting[]
  followUps: FollowUp[]
  text: string
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

export async function keepUp(friends: FriendStore, living: LivingStore, input: { now?: Date } = {}): Promise<KeepUp> {
  const now = input.now ?? new Date()
  const rooms = await living.listRooms()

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
    drifting.push({ friendId: party, name: friend.name, lastContactAt: last.get(party)!, usualGapDays, silentDays, matters })
  }
  drifting.sort((a, b) => b.silentDays / b.usualGapDays - a.silentDays / a.usualGapDays)

  const horizon = now.getTime() + FOLLOW_UP_HORIZON_DAYS * DAY_MS
  const followUps: FollowUp[] = []
  for (const impression of await living.listImpressions()) {
    if (impression.kind !== "follow_up" || impression.doneAt) continue
    if (impression.dueAt && Date.parse(impression.dueAt) > horizon) continue
    if (bandOf(strengthAt(impression, now)) === "faded") continue
    const friendId = "person" in impression.about ? impression.about.person : undefined
    const room = "room" in impression.about ? impression.about.room : undefined
    const name = friendId ? ((await friends.get(friendId))?.name ?? friendId) : ((await living.getRoom(room!))?.name ?? room!)
    followUps.push({ id: impression.id, ...(friendId ? { friendId } : { room }), name, text: impression.text, ...(impression.dueAt ? { dueAt: impression.dueAt } : {}) })
  }
  // Dated follow-ups first, soonest first; undated after them.
  followUps.sort((a, b) => (a.dueAt ?? "\uffff").localeCompare(b.dueAt ?? "\uffff"))

  const text: string[] = []
  for (const d of drifting) {
    text.push(`${d.name}: quiet for ${d.silentDays} days (usually every ${d.usualGapDays}).${d.matters.length > 0 ? ` What matters to them: ${d.matters.map((m) => m.text).join("; ")}.` : ""}`)
  }
  for (const f of followUps) text.push(`Follow up with ${f.name}${f.dueAt ? ` by ${f.dueAt.slice(0, 10)}` : ""}: ${f.text} (observe followed_up with impressionId ${f.id} when done)`)
  if (text.length === 0) text.push("Nobody has drifted and no follow-ups are due.")

  emitNervesEvent({ component: "friends", event: "friends.kept_up", message: "checked who to keep up with", meta: { drifting: drifting.length, followUps: followUps.length } })
  return { ok: true, drifting, followUps, text: text.join("\n") }
}
