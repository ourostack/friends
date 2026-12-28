// observe — remember what just happened in a room. Cheap, constant and model-free: it keeps the event, tags feedback
// by a small word list, and closes follow-ups. Senders are looked up and never created, so observing has no effect on
// anyone's record or trust.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { isIdentityProvider } from "../types"
import type { LivingStore } from "./store"
import { feedbackSignals, isToAgent, target } from "./room-read"
import type { FeedbackSignal, Impression, Observation, ObservationType, PartyRef, PersonRhythm, RoomKind, RoomLog } from "./types"
import { AGENT, QUOTE_LIMIT } from "./types"
import { dreamDue } from "./rhythm"
import { dayIn, isTimeZone } from "./clock"
import { noteActivity, restate } from "./person-rhythm"
import { isSafeRecordId } from "../util/safe-id"
import { evidenceOf, newImpression, withEvidence } from "./impressions"
import { lastSaid, limitHolds, nextTime } from "./math"
import { dueZone } from "./room-clock"
import { observationId } from "./observation-id"
import { newestObservations } from "./join"
import { toldAfter, waitingIn } from "./unread"

export interface ObserveEvent {
  type: ObservationType
  /** ISO time it happened; defaults to now. Give the real time of one told late: it still counts as unread until now.
   * A time later than now counts as now. */
  at?: string
  /** `agent`, a friend id, or `provider:externalId`. */
  from: string
  to?: string[]
  replyTo?: string
  /** For the agent's own message or rest: the messages it had read since its last one, by `messageId` or observation id.
   * It then settles those alone, whatever order friends is told in. Lists add up, and one told again adds to its list, so
   * a message with a `messageId` stays owed until one names it. Without a list, and for a message with no `messageId`, it
   * settles all that friends was told of before it, so a harness that sends lists sends one every time. */
  read?: string[]
  messageId?: string
  text?: string
  reaction?: string
  impressionId?: string
  /** For `ruled_out`: the limit that doesn't allow the follow-up. */
  limitId?: string
  /** The sender's IANA time zone, when the sense knows their device's. */
  timeZone?: string
}

export interface ObserveInput {
  room: { id: string; name?: string; kind?: RoomKind }
  events: ObserveEvent[]
  now?: Date
}

export type ObserveResult =
  | {
      ok: true
      status: "recorded"
      room: string
      recorded: string[]
      feedback: { observationId: string; signals: FeedbackSignal[] }[]
      closedFollowUps: string[]
      /** Whereabouts recorded from location shares: who, and where. */
      whereabouts: { impressionId: string; person: string; place: { lat: number; lon: number }; at: string }[]
      /** Observations since this room was last reflected on. */
      unreflected: number
      dreamDue: boolean
    }
  | { ok: false; status: "invalid"; message: string }

const TYPES: ReadonlySet<string> = new Set<ObservationType>(["message", "reaction", "rest", "followed_up", "ruled_out", "overtaken"])

/** A party as stored: the agent, a known friend's id, or the handle as given. */
export async function resolveParty(store: FriendStore, raw: string): Promise<PartyRef> {
  const party = raw.trim()
  if (party === AGENT) return AGENT
  // A store may find someone by name; what is kept about them goes by their id.
  const known = await store.get(party)
  if (known) return known.id
  const colon = party.indexOf(":")
  if (colon > 0) {
    const provider = party.slice(0, colon)
    const externalId = party.slice(colon + 1)
    if (isIdentityProvider(provider)) {
      const friend = await store.findByExternalId(provider, externalId)
      if (friend) return friend.id
    }
  }
  return party
}

function invalid(message: string): ObserveResult {
  return { ok: false, status: "invalid", message }
}

function checkEvent(event: ObserveEvent, index: number): string | null {
  const where = `events[${index}]`
  if (!event || typeof event !== "object") return `${where} must be an object`
  if (!TYPES.has(event.type)) return `${where}.type must be message, reaction, rest, followed_up, ruled_out or overtaken`
  if (typeof event.from !== "string" || event.from.trim() === "") return `${where}.from must name who did it: agent, a friend id or provider:externalId`
  if (event.at !== undefined && Number.isNaN(Date.parse(event.at))) return `${where}.at must be an ISO time`
  if (event.to !== undefined && (!Array.isArray(event.to) || event.to.some((to) => typeof to !== "string"))) return `${where}.to must be a list of parties`
  if (event.read !== undefined && (!Array.isArray(event.read) || event.read.some((id) => typeof id !== "string" || !id))) return `${where}.read must be a list of message ids`
  if (event.read !== undefined && (event.from.trim() !== AGENT || (event.type !== "message" && event.type !== "rest"))) return `${where}.read goes with the agent's own message or rest: what it had read by then`
  if (event.type === "reaction" && (typeof event.reaction !== "string" || !event.replyTo)) return `${where} is a reaction: give reaction and replyTo`
  if (event.timeZone !== undefined && (typeof event.timeZone !== "string" || !isTimeZone(event.timeZone))) return `${where}.timeZone must be an IANA time zone such as America/Los_Angeles`
  if (event.type === "followed_up" && typeof event.impressionId !== "string") return `${where} is followed_up: give the follow-up's impressionId`
  if (event.type === "ruled_out" && (typeof event.impressionId !== "string" || typeof event.limitId !== "string")) return `${where} is ruled_out: give the follow-up's impressionId and the limitId of the limit that doesn't allow it`
  if (event.type === "overtaken" && (typeof event.impressionId !== "string" || (!event.replyTo && (typeof event.text !== "string" || !event.text.trim())))) return `${where} is overtaken: give the follow-up's impressionId, and replyTo (the message that settled it) or text (why it no longer matters)`
  return null
}

export async function observe(friends: FriendStore, living: LivingStore, input: ObserveInput): Promise<ObserveResult> {
  const roomId = typeof input.room?.id === "string" ? input.room.id.trim() : ""
  if (roomId === "") return invalid("room.id is required: the group's external id, or the 1:1 chat's id")
  if (!Array.isArray(input.events) || input.events.length === 0) return invalid("events must list at least one event")
  for (const [index, event] of input.events.entries()) {
    const problem = checkEvent(event, index)
    if (problem) return invalid(problem)
  }
  const now = input.now ?? new Date()

  const resolved = await Promise.all(
    input.events.map(async (event) => ({
      event,
      from: await resolveParty(friends, event.from),
      to: event.to ? await Promise.all(event.to.map((to) => resolveParty(friends, to))) : undefined,
    })),
  )

  // Nothing friends is told of is still to happen: a later time is from a clock that runs ahead (#1068). It counts as now,
  // or as just before the next event, so a question stays before its answer.
  const times = input.events.map((event) => Date.parse(event.at ?? now.toISOString()))
  for (let i = times.length - 1; i >= 0; i--) if (times[i] > now.getTime()) times[i] = Math.min(now.getTime(), (times[i + 1] ?? Infinity) - 1)

  let kept: { event: ObserveEvent; from: PartyRef; observation: Observation }[] = []
  const room = (await living.updateRoom(roomId, (current) => {
    const log: RoomLog = current ?? {
      id: roomId,
      kind: input.room.kind ?? "group",
      observations: [],
      createdAt: now.toISOString(),
    }
    const observations = [...log.observations]
    kept = []
    let added = false
    for (const [index, { event, from, to }] of resolved.entries()) {
      // Told of again, as by a harness that restarted in the middle of answering it.
      const held = event.type === "message" && event.messageId ? observations.findIndex((o) => o.type === "message" && o.messageId === event.messageId && o.from === from) : -1
      if (held >= 0) {
        // The harness can know only now what it had read.
        if (event.read) {
          observations[held] = { ...observations[held], read: [...new Set([...(observations[held].read ?? []), ...event.read])] }
          added = true
        }
        continue
      }
      const at = new Date(times[index]).toISOString()
      const observation: Observation = {
        id: observationId(from, event, observations),
        at,
        ...toldAfter(at, now, observations, log),
        type: event.type,
        from,
        ...(to && to.length > 0 ? { to } : {}),
        ...(event.replyTo ? { replyTo: event.replyTo } : {}),
        ...(event.read ? { read: event.read } : {}),
        ...(event.messageId ? { messageId: event.messageId } : {}),
        ...(typeof event.text === "string" && event.text.trim() ? { text: coarsen(event.text.trim()).slice(0, QUOTE_LIMIT) } : {}),
        ...(event.reaction ? { reaction: event.reaction } : {}),
        ...(event.impressionId ? { impressionId: event.impressionId } : {}),
        ...(event.limitId ? { limitId: event.limitId } : {}),
      }
      if (observation.type === "message" && from !== AGENT && observation.text) {
        const previous = observations[observations.length - 1]
        const aimedAtAgent = isToAgent(observation, observations) || previous?.from === AGENT
        const signals = aimedAtAgent ? feedbackSignals(observation.text) : []
        if (signals.length > 0) observation.signals = signals
      }
      observations.push(observation)
      kept.push({ event, from, observation })
    }
    if (kept.length === 0) return added ? { ...log, observations } : log
    return {
      ...log,
      name: input.room.name ?? log.name,
      kind: input.room.kind ?? log.kind,
      observations: newestObservations(observations),
    }
  }))!
  const recorded = kept.map(({ observation }) => observation)

  // Each person's clock: their message times, and the zone their device reported. One write per person.
  const byPerson = new Map<string, Array<{ event: ObserveEvent; at: Date }>>()
  for (const { event, from, observation } of kept) {
    if (event.type !== "message" && !event.timeZone) continue
    const list = byPerson.get(from) ?? []
    list.push({ event, at: new Date(observation.at) })
    byPerson.set(from, list)
  }
  for (const [from, events] of byPerson) {
    if (from === AGENT || !isSafeRecordId(from) || !(await friends.get(from))) continue
    await living.updateRhythm(from, (current) =>
      events.reduce<PersonRhythm | null>(
        (rhythm, { event, at }) =>
          event.type === "message" ? noteActivity(rhythm, from, at, now, event.timeZone) : restate(rhythm, from, event.timeZone!, now, "sense"),
        current,
      )!,
    )
  }

  const closedFollowUps = await closeFollowUps(friends, living, room, recorded, now)
  const whereabouts = await noteLocationShares(friends, living, roomId, kept)
  const unreflected = waitingIn(room).length

  emitNervesEvent({
    component: "friends",
    event: "friends.observed",
    message: "observed room events",
    meta: { recorded: recorded.length, closedFollowUps: closedFollowUps.length },
  })

  return {
    ok: true,
    status: "recorded",
    room: roomId,
    recorded: recorded.map((observation) => observation.id),
    feedback: recorded.filter((o) => o.signals).map((o) => ({ observationId: o.id, signals: o.signals! })),
    closedFollowUps,
    whereabouts,
    unreflected,
    dreamDue: dreamDue(await living.getState(), now),
  }
}

const CLOSES: ReadonlySet<string> = new Set<ObservationType>(["followed_up", "ruled_out", "overtaken"])

async function closeFollowUps(friends: FriendStore, living: LivingStore, room: RoomLog, recorded: Observation[], now: Date): Promise<string[]> {
  const closing = new Map(recorded.filter((o) => CLOSES.has(o.type)).map((o) => [o.impressionId!, o]))
  if (closing.size === 0) return []
  const closed: string[] = []
  const all = await living.listImpressions()
  for (const impression of all) {
    const by = closing.get(impression.id)
    if (!by || impression.kind !== "follow_up" || impression.doneAt) continue
    // Only a limit that still holds can rule one out.
    if (by.type === "ruled_out" && !all.some((item) => item.id === by.limitId && limitHolds(item, now))) continue
    // Words newer than any it came from settle it, or the agent's own; with neither, nothing says it was settled.
    const reply = target(by, room.observations)
    const settled = reply?.text && reply.at > lastSaid(impression) ? reply : by
    if (by.type === "overtaken" && !settled.text) continue
    const zone = await dueZone(friends, living, impression.about)
    // Told twice of the same time done, as by a harness that tried again.
    const today = (o: Observation) => dayIn(new Date(o.at), zone ?? "UTC")
    const again = room.observations.some((o) => o.type === "followed_up" && o.impressionId === impression.id && today(o) === today(by) && !recorded.some((one) => one.id === o.id))
    if (by.type === "followed_up" && impression.everyDays && again) continue
    const change = (item: Impression): Impression => {
      // Doing one that repeats settles this time only.
      if (by.type === "followed_up" && item.dueAt && item.everyDays) return { ...item, dueAt: nextTime({ dueAt: item.dueAt, everyDays: item.everyDays }, new Date(by.at), zone), didAt: by.at }
      const done = { ...item, doneAt: now.toISOString() }
      if (by.type === "ruled_out") return { ...done, ruledOutBy: by.limitId }
      return by.type === "overtaken" ? withEvidence({ ...done, overtakenBy: settled.id }, [evidenceOf(room.id, settled)]) : done
    }
    await living.updateImpressions(impression.about, (list) => list.map((item) => (item.id === impression.id ? change(item) : item)))
    closed.push(impression.id)
  }
  return closed
}


/** The iMessage sense's Find My line: `[shared location: 37.3347,-122.0090 ±3m, moving 3.6 m/s, at 2026-12-21T10:46:25Z; ...]`. */
const SHARED_LOCATION = /\[shared location: (-?\d{1,3}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)[^\]]*\]/
const SHARED_AT = /\bat (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/

export function parseSharedLocation(text: string): { lat: number; lon: number; at?: string } | null {
  const match = SHARED_LOCATION.exec(text)
  if (!match) return null
  const lat = Number(match[1])
  const lon = Number(match[2])
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  const when = SHARED_AT.exec(match[0])?.[1]
  const at = when && !Number.isNaN(Date.parse(when)) ? new Date(when).toISOString() : undefined
  return { lat, lon, ...(at ? { at } : {}) }
}

const round2 = (value: number) => Math.round(value * 100) / 100

/** A shared location kept in a room's log only to about a kilometre. */
function coarsen(text: string): string {
  return text.replace(/(\[shared location: )(-?\d{1,3}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)(?: ±\d+m)?/g, (_all, head: string, lat: string, lon: string) => `${head}${round2(Number(lat))},${round2(Number(lon))}`)
}

/** A location someone shared becomes where they are, fading over a day. Only their latest share is kept. */
async function noteLocationShares(
  friends: FriendStore,
  living: LivingStore,
  room: string,
  events: { event: ObserveEvent; from: PartyRef; observation: Observation }[],
): Promise<{ impressionId: string; person: string; place: { lat: number; lon: number }; at: string }[]> {
  const noted: { impressionId: string; person: string; place: { lat: number; lon: number }; at: string }[] = []
  for (const { event, from, observation } of events) {
    if (event.type !== "message" || typeof event.text !== "string" || from === AGENT) continue
    const share = parseSharedLocation(event.text)
    if (!share || !isSafeRecordId(from) || !(await friends.get(from))) continue
    // A share is never newer than the message that carried it.
    const at = share.at && share.at < observation.at ? share.at : observation.at
    const place = { lat: round2(share.lat), lon: round2(share.lon) }
    const impression = newImpression({
      about: { person: from },
      kind: "whereabouts",
      text: `shared location ${place.lat},${place.lon}`,
      basis: "stated",
      evidence: [{ room, observationId: observation.id, at: observation.at }],
      now: new Date(at),
      extra: { saidBy: from, source: "shared_location", place },
    })
    let kept = true
    await living.updateImpressions({ person: from }, (list) => {
      const previous = list.find((item) => item.source === "shared_location")
      kept = !previous || previous.lastConfirmedAt <= at
      return kept ? [...list.filter((item) => item !== previous), impression] : list
    })
    if (!kept) continue
    noted.push({ impressionId: impression.id, person: from, place, at })
  }
  return noted
}
