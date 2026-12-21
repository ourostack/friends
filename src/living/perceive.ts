// perceive — the social picture of a room, for the agent's turn context. Perception, not rules: who's here, who is
// being addressed and whose turn it is, how the room is moving and how the agent is landing, the room's norms, and what
// the agent thinks of each person, strong impressions prominent and weak ones faint. For the agent's own eyes only.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import type { FriendRecord, TrustLevel } from "../types"
import { liveImpressions } from "./impressions"
import type { ImpressionView } from "./impressions"
import { agentLanding, tempo, turn } from "./room-read"
import type { AgentLanding, Tempo } from "./room-read"
import { dreamDue } from "./rhythm"
import type { LivingStore } from "./store"
import type { PartyRef, RoomKind } from "./types"
import { AGENT } from "./types"
import { clockOf, describeClock, emptyActivity, inferTimeZone, rhythmOf } from "./clock"
import type { Clock } from "./clock"

/** Impressions shown per person or room; the rest are a call to `impressions` away. */
const SHOWN = 4

export interface PerceivedImpression {
  id: string
  band: ImpressionView["band"]
  basis: ImpressionView["basis"]
  kind: ImpressionView["kind"]
  text: string
}

export interface PerceivedMember {
  party: PartyRef
  name: string
  friendId?: string
  trust?: TrustLevel
  kind?: "human" | "agent"
  lastSpokeAt?: string
  /** Their local time and whether they are likely up, when their time zone is known or can be guessed. */
  clock?: Clock
  impressions: PerceivedImpression[]
}

export interface Perception {
  ok: true
  room: { id: string; name?: string; kind: RoomKind; clock?: Clock }
  members: PerceivedMember[]
  now: { lastSpeaker?: string; addressedTo: string[]; toYou: boolean; yourTurn: boolean; waitingOnYou: { observationId: string; from: string; quote?: string }[] }
  tempo: Tempo
  landing: AgentLanding
  norms: PerceivedImpression[]
  roomImpressions: PerceivedImpression[]
  dreamDue: boolean
  /** The picture as a few lines, ready for the turn context. */
  text: string
}

export interface PerceiveInput {
  room: string
  /** The agent's name, so a message that names it counts as addressed to it. */
  self?: string
  now?: Date
}

function brief(view: ImpressionView): PerceivedImpression {
  return { id: view.id, band: view.band, basis: view.basis, kind: view.kind, text: view.text }
}

function line(item: PerceivedImpression): string {
  return `${item.band}${item.basis === "stated" ? ", said outright" : ""}: ${item.text}`
}

export async function perceive(
  friends: FriendStore,
  living: LivingStore,
  input: PerceiveInput,
): Promise<Perception | { ok: false; status: "invalid" | "not_found"; message: string }> {
  const roomId = typeof input.room === "string" ? input.room.trim() : ""
  if (roomId === "") return { ok: false, status: "invalid", message: "room is required: the group's external id, or the 1:1 chat's id" }
  const now = input.now ?? new Date()
  const log = await living.getRoom(roomId)
  const linked: FriendRecord[] = (await friends.listAll?.())?.filter((f) => f.externalIds.some((e) => e.externalId === roomId)) ?? []
  if (!log && linked.length === 0) {
    return { ok: false, status: "not_found", message: `nothing is known about room '${roomId}'; call observe with its events, or upsert_group with its members` }
  }
  const observations = log?.observations ?? []

  // Members: linked to the room, or seen in it.
  const parties = new Map<PartyRef, FriendRecord | null>(linked.map((friend) => [friend.id, friend]))
  for (const o of observations) for (const party of [o.from, ...(o.to ?? [])]) if (party !== AGENT && !parties.has(party)) parties.set(party, await friends.get(party))
  const members: PerceivedMember[] = []
  for (const [party, friend] of parties) {
    const spoke = observations.filter((o) => o.from === party && o.type === "message")
    const rhythm = friend ? await living.getRhythm(friend.id) : null
    const clock = rhythm?.timeZone
      ? clockOf({ timeZone: rhythm.timeZone, basis: rhythm.timeZoneBasis!, activeHours: rhythm.activeHours, quietHours: rhythm.quietHours, now, isPerson: true })
      : undefined
    members.push({
      party,
      name: friend?.name ?? party,
      ...(friend ? { friendId: friend.id, trust: friend.trustLevel ?? "stranger", kind: friend.kind ?? "human" } : {}),
      ...(spoke.length > 0 ? { lastSpokeAt: spoke[spoke.length - 1].at } : {}),
      ...(clock ? { clock } : {}),
      impressions: friend ? (await liveImpressions(friends, living, { person: friend.id }, now)).slice(0, SHOWN).map(brief) : [],
    })
  }
  members.sort((a, b) => (b.lastSpokeAt ?? "").localeCompare(a.lastSpokeAt ?? ""))
  const nameOf = (party: string) => (party === AGENT ? "you" : members.find((m) => m.party === party)!.name)

  const roomViews = await liveImpressions(friends, living, { room: roomId }, now)
  const norms = roomViews.filter((v) => v.kind === "norm").map(brief)
  const roomImpressions = roomViews.filter((v) => v.kind !== "norm").slice(0, SHOWN).map(brief)
  const current = turn(observations, input.self)
  const pace = tempo(observations, now)
  const landing = agentLanding(observations)
  const roomClock = clockForRoom(log?.timeZone, members, observations, now)
  const room = { id: roomId, ...(log?.name ? { name: log.name } : {}), kind: log?.kind ?? "group", ...(roomClock ? { clock: roomClock } : {}) }

  const text: string[] = []
  text.push(`Room: ${room.name ?? room.id} (${room.kind === "direct" ? "1:1" : `group, ${count(members.length, "person", "people")}`})${roomClock && room.kind === "group" ? `, ${describeClock(roomClock)} there` : ""}. Your own impressions below are private to you.`)
  text.push(
    `Pace: ${count(pace.messagesLastHour, "message")} in the last hour; you said ${pace.agentShare.agent} of the last ${pace.agentShare.of}.` +
      (landing.ignored > 0 ? ` ${landing.ignored} of your recent messages went unanswered.` : "") +
      (landing.reactions.length > 0 ? ` Reactions to you: ${landing.reactions.join(" ")}.` : ""),
  )
  for (const norm of norms) text.push(`Norm (${line(norm)})`)
  for (const item of roomImpressions) text.push(`About the room (${line(item)})`)
  if (current.yourTurn) {
    text.push(`Now: waiting on you: ${current.waitingOnYou.map((o) => `${nameOf(o.from)}${o.text ? ` ("${o.text}")` : ""}`).join("; ")}.`)
  } else if (current.lastSpeaker) {
    const to = current.addressedTo.map(nameOf)
    text.push(`Now: ${nameOf(current.lastSpeaker)} spoke last${to.length > 0 ? `, to ${to.join(" and ")}` : ""}. Nothing is waiting on you.`)
  }
  for (const member of members) {
    const about = member.impressions.map(line).join("; ")
    text.push(`${member.name}${member.trust ? ` (${member.trust})` : ""}${member.clock ? `, ${describeClock(member.clock)}` : ""}${about ? `: ${about}` : ""}`)
  }

  emitNervesEvent({ component: "friends", event: "friends.perceived", message: "perceived a room", meta: { members: members.length, yourTurn: current.yourTurn } })

  return {
    ok: true,
    room,
    members,
    now: {
      ...(current.lastSpeaker ? { lastSpeaker: current.lastSpeaker } : {}),
      addressedTo: current.addressedTo,
      toYou: current.toYou,
      yourTurn: current.yourTurn,
      waitingOnYou: current.waitingOnYou.map((o) => ({ observationId: o.id, from: o.from, ...(o.text ? { quote: o.text } : {}) })),
    },
    tempo: pace,
    landing,
    norms,
    roomImpressions: roomImpressions,
    dreamDue: dreamDue(await living.getState(), now),
    text: text.join("\n"),
  }
}

/** "1 message", "2 messages", "1 person", "3 people". */
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** The room's clock: its stated zone, else the zone most of its members share, else one guessed from its messages. */
function clockForRoom(stated: string | undefined, members: readonly PerceivedMember[], observations: readonly { type: string; at: string }[], now: Date): Clock | undefined {
  const counts = new Map<string, number>()
  for (const member of members) if (member.clock) counts.set(member.clock.timeZone, (counts.get(member.clock.timeZone) ?? 0) + 1)
  const shared = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  const activity = emptyActivity()
  const days = new Set<number>()
  for (const o of observations) {
    if (o.type !== "message") continue
    const at = new Date(o.at)
    activity.utcHourCounts[at.getUTCHours()] += 1
    activity.messages += 1
    days.add(Math.floor(at.getTime() / 86_400_000))
  }
  activity.activeDays = days.size
  const timeZone = stated ?? shared ?? inferTimeZone(activity)
  if (!timeZone) return undefined
  const rhythm = rhythmOf(activity, timeZone, now)
  return clockOf({ timeZone, basis: stated || (shared && members.find((m) => m.clock?.timeZone === shared)?.clock?.basis === "stated") ? "stated" : "inferred", activeHours: rhythm?.activeHours, quietHours: rhythm?.quietHours, now, isPerson: false })
}
