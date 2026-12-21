// observe — remember what just happened in a room. Cheap, constant and model-free: it keeps the event, tags feedback
// by a small word list, and closes follow-ups. Senders are looked up and never created, so observing has no effect on
// anyone's record or trust.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { isIdentityProvider } from "../types"
import type { LivingStore } from "./store"
import { feedbackSignals, isToAgent } from "./room-read"
import type { FeedbackSignal, Observation, ObservationType, PartyRef, PersonRhythm, RoomKind, RoomLog } from "./types"
import { AGENT, QUOTE_LIMIT, ROOM_LOG_LIMIT } from "./types"
import { dreamDue } from "./rhythm"
import { isTimeZone } from "./clock"
import { noteActivity, restate } from "./person-rhythm"
import { isSafeRecordId } from "../util/safe-id"

export interface ObserveEvent {
  type: ObservationType
  /** ISO time it happened; defaults to now. */
  at?: string
  /** `agent`, a friend id, or `provider:externalId`. */
  from: string
  to?: string[]
  replyTo?: string
  messageId?: string
  text?: string
  reaction?: string
  impressionId?: string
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
      /** Observations since this room was last reflected on. */
      unreflected: number
      dreamDue: boolean
    }
  | { ok: false; status: "invalid"; message: string }

const TYPES: ReadonlySet<string> = new Set<ObservationType>(["message", "reaction", "rest", "followed_up"])

/** A party as stored: the agent, a known friend's id, or the handle as given. */
export async function resolveParty(store: FriendStore, raw: string): Promise<PartyRef> {
  const party = raw.trim()
  if (party === AGENT) return AGENT
  if (await store.get(party)) return party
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
  if (!TYPES.has(event.type)) return `${where}.type must be message, reaction, rest or followed_up`
  if (typeof event.from !== "string" || event.from.trim() === "") return `${where}.from must name who did it: agent, a friend id or provider:externalId`
  if (event.at !== undefined && Number.isNaN(Date.parse(event.at))) return `${where}.at must be an ISO time`
  if (event.to !== undefined && (!Array.isArray(event.to) || event.to.some((to) => typeof to !== "string"))) return `${where}.to must be a list of parties`
  if (event.type === "reaction" && (typeof event.reaction !== "string" || !event.replyTo)) return `${where} is a reaction: give reaction and replyTo`
  if (event.timeZone !== undefined && (typeof event.timeZone !== "string" || !isTimeZone(event.timeZone))) return `${where}.timeZone must be an IANA time zone such as America/Los_Angeles`
  if (event.type === "followed_up" && typeof event.impressionId !== "string") return `${where} is followed_up: give the follow-up's impressionId`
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

  const recorded: Observation[] = []
  const room = (await living.updateRoom(roomId, (current) => {
    const log: RoomLog = current ?? {
      id: roomId,
      kind: input.room.kind ?? "group",
      observations: [],
      seq: 0,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }
    const observations = [...log.observations]
    let seq = log.seq
    for (const { event, from, to } of resolved) {
      seq += 1
      const observation: Observation = {
        id: `o${seq}`,
        at: new Date(event.at ?? now).toISOString(),
        type: event.type,
        from,
        ...(to && to.length > 0 ? { to } : {}),
        ...(event.replyTo ? { replyTo: event.replyTo } : {}),
        ...(event.messageId ? { messageId: event.messageId } : {}),
        ...(typeof event.text === "string" && event.text.trim() ? { text: event.text.trim().slice(0, QUOTE_LIMIT) } : {}),
        ...(event.reaction ? { reaction: event.reaction } : {}),
        ...(event.impressionId ? { impressionId: event.impressionId } : {}),
      }
      if (observation.type === "message" && from !== AGENT && observation.text) {
        const previous = observations[observations.length - 1]
        const aimedAtAgent = isToAgent(observation, observations) || previous?.from === AGENT
        const signals = aimedAtAgent ? feedbackSignals(observation.text) : []
        if (signals.length > 0) observation.signals = signals
      }
      observations.push(observation)
      recorded.push(observation)
    }
    return {
      ...log,
      name: input.room.name ?? log.name,
      kind: input.room.kind ?? log.kind,
      observations: observations.slice(-ROOM_LOG_LIMIT),
      seq,
      updatedAt: now.toISOString(),
    }
  }))!

  // Each person's clock: their message times, and the zone their device reported. One write per person.
  const byPerson = new Map<string, Array<{ event: ObserveEvent; at: Date }>>()
  for (const [index, { event, from }] of resolved.entries()) {
    if (event.type !== "message" && !event.timeZone) continue
    const list = byPerson.get(from) ?? []
    list.push({ event, at: new Date(recorded[index].at) })
    byPerson.set(from, list)
  }
  for (const [from, events] of byPerson) {
    if (from === AGENT || !isSafeRecordId(from) || !(await friends.get(from))) continue
    await living.updateRhythm(from, (current) =>
      events.reduce<PersonRhythm | null>(
        (rhythm, { event, at }) =>
          event.type === "message" ? noteActivity(rhythm, from, at, now, event.timeZone) : restate(rhythm, from, { timeZone: event.timeZone }, now, "sense"),
        current,
      )!,
    )
  }

  const closedFollowUps = await closeFollowUps(living, recorded, now)
  const lastReflected = room.lastReflectedAt ? Date.parse(room.lastReflectedAt) : -Infinity
  const unreflected = room.observations.filter((observation) => Date.parse(observation.at) > lastReflected).length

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
    unreflected,
    dreamDue: dreamDue(await living.getState(), now),
  }
}

async function closeFollowUps(living: LivingStore, recorded: Observation[], now: Date): Promise<string[]> {
  const ids = new Set(recorded.filter((o) => o.type === "followed_up").map((o) => o.impressionId!))
  if (ids.size === 0) return []
  const closed: string[] = []
  for (const impression of await living.listImpressions()) {
    if (!ids.has(impression.id) || impression.kind !== "follow_up" || impression.doneAt) continue
    await living.updateImpressions(impression.about, (list) =>
      list.map((item) => (item.id === impression.id ? { ...item, doneAt: now.toISOString() } : item)),
    )
    closed.push(impression.id)
  }
  return closed
}

