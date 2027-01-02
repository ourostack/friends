// perceive — the social picture of a room, for the agent's turn context. Perception, not rules: who's here, who is
// being addressed and whose turn it is, how the room is moving and how the agent is landing, the room's norms, and what
// the agent thinks of each person, strong impressions prominent and weak ones faint. For the agent's own eyes only.
import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { isHearsay } from "../trust-source"
import type { TrustLevel } from "../types"
import { liveImpressions } from "./impressions"
import type { ImpressionView } from "./impressions"
import { agentLanding, tempo, turn } from "./room-read"
import type { Addressing, AgentLanding, Tempo, Turn, Verdict } from "./room-read"
import { dreamDue } from "./rhythm"
import type { LivingStore } from "./store"
import type { PartyRef, RoomKind } from "./types"
import { AGENT } from "./types"
import { clockOf, describeClock } from "./clock"
import type { Clock } from "./clock"
import { dueSoon } from "./math"
import { ago, describeDue, describeImpression, nameLookup, promised, secondsSince, zoneOf } from "./impressions"
import { describeWhereabouts, isWhereKind, touchesPhysical, whereaboutsAround } from "./whereabouts"
import type { PersonWhereabouts } from "./whereabouts"
import { busyZone, roomParties, sharedZone } from "./room-clock"

/** Impressions, and apart from them norms, shown per person or room; the rest are a call to `impressions` away. */
const SHOWN = 4
/** Things about each person in the text, a sentence each. Ari 2026-12-31: about 20k tokens in all before a person's first word; this is the picture's share; guess. */
const TOLD = 3
/** Promises due within a day that are shown; the rest are counted. */
const DUE_SHOWN = 8
/** One thing thought of somebody or the room that can wait: no norm, and nothing due soon. */
const CAN_WAIT = { waits: "about", count: 1 } as const

/** Another agent's world: what it works on and cares about, in the words these lead with. */
const WORLD: Partial<Record<ImpressionView["kind"], string>> = { works_on: "works on ", matters: "cares about: " }

export interface PerceivedImpression {
  id: string
  version?: string
  band: ImpressionView["band"]
  basis: ImpressionView["basis"]
  kind: ImpressionView["kind"]
  text: string
  /** When a follow-up is due, or something that repeats next happens. */
  dueAt?: string
  everyDays?: number
  /** On a limit, who set it and the span it applies to. */
  saidBy?: PartyRef
  validFrom?: string
  validUntil?: string
  endsWhen?: string
  /** A limit announced ahead of time; its current strength is still zero. */
  holds?: "later"
}

/** Something you said you would do, for this room or someone in it. */
export interface PerceivedPromise extends PerceivedImpression {
  /** Whom it is for. */
  to: string
}

export interface PerceivedMember {
  party: PartyRef
  name: string
  friendId?: string
  trust?: TrustLevel
  /** Set when nobody chose `trust`: it came from a shared group or somebody's word. */
  trustByDefault?: true
  kind?: "human" | "agent"
  lastSpokeAt?: string
  /** Their local time, when their time zone is known or can be guessed. */
  clock?: Clock
  impressions: PerceivedImpression[]
}

export interface Perception {
  ok: true
  room: { id: string; name?: string; kind: RoomKind; clock?: Clock }
  members: PerceivedMember[]
  now: {
    lastSpeaker?: string
    /** Who the latest message picked to speak next: you, someone else, or nobody (the room). */
    addressing?: Addressing
    addressedTo: string[]
    yourTurn: boolean
    /** What was asked of you and not yet answered, oldest first. */
    owed: { observationId: string; from: string; quote?: string; ageSeconds: number }[]
    /** Whether to speak, ready-made, and why. */
    speak?: Verdict
  }
  tempo: Tempo
  landing: AgentLanding
  norms: PerceivedImpression[]
  roomImpressions: PerceivedImpression[]
  /** What you promised this room and the people in it and haven't done, soonest first. */
  promises: PerceivedPromise[]
  /** Where everyone around the room is, who they are to each other, and the limits people set, each with who said it. */
  whereabouts: PersonWhereabouts[]
  /** Whether the conversation touches something physical, so where people are matters now. */
  physical: boolean
  dreamDue: boolean
  /** The picture as a few lines, ready for the turn context. */
  text: string
  /** `text` in pieces, when asked for: joined as they are, they are `text`. */
  parts?: PicturePart[]
}

/** A piece of the picture. One that can wait says so, for a turn with no room for everything. */
export interface PicturePart {
  text: string
  /** What may be left out: a thing thought of a person or the room, or where people are while nothing physical is talked of. */
  waits?: "about" | "where"
  /** How many things it tells. */
  count?: number
}

export interface PerceiveInput {
  room: string
  /** The agent's name, so a message that names it counts as addressed to it. */
  self?: string
  /** Give the text in parts too. */
  parts?: boolean
  now?: Date
}

function brief(view: ImpressionView): PerceivedImpression {
  return {
    id: view.id, version: view.version, band: view.band, basis: view.basis, kind: view.kind, text: view.text,
    ...(view.dueAt ? { dueAt: view.dueAt } : {}),
    ...(view.everyDays ? { everyDays: view.everyDays } : {}),
    ...(view.kind === "limit" ? {
      ...(view.saidBy ? { saidBy: view.saidBy } : {}),
      ...(view.validFrom ? { validFrom: view.validFrom } : {}),
      ...(view.validUntil ? { validUntil: view.validUntil } : {}),
      ...(view.endsWhen ? { endsWhen: view.endsWhen } : {}),
      ...(view.holds === "later" ? { holds: view.holds } : {}),
    } : {}),
  }
}

function line(item: Pick<ImpressionView, "kind" | "band" | "basis" | "text" | "dueAt" | "everyDays">, now: Date, zone?: string): string {
  const due = describeDue(item, now, zone)
  return `${item.band}${item.basis === "stated" ? ", said outright" : ""}: ${WORLD[item.kind] ?? ""}${item.text}${due ? ` (${due})` : ""}`
}

export async function perceive(
  store: FriendStore,
  living: LivingStore,
  input: PerceiveInput,
): Promise<Perception | { ok: false; status: "invalid" | "not_found"; message: string }> {
  const roomId = typeof input.room === "string" ? input.room.trim() : ""
  if (roomId === "") return { ok: false, status: "invalid", message: "room is required: the group's external id, or the 1:1 chat's id" }
  const now = input.now ?? new Date()
  const friends = store.readingOnce?.() ?? store
  const log = await living.getRoom(roomId)
  const parties = await roomParties(friends, roomId, log)
  if (!log && parties.size === 0) {
    return { ok: false, status: "not_found", message: `nothing is known about room '${roomId}'; call observe with its events, or upsert_group with its members` }
  }
  const observations = log?.observations ?? []

  const members: PerceivedMember[] = []
  const about = new Map<PerceivedMember, PicturePart[]>()
  const untold = new Map<string, number>()
  let promises: (PerceivedPromise & { zone?: string; about: string })[] = []
  // A message kept under a handle stays the handle's, because it may have been someone else's then. It only stops us
  // saying that whoever holds the handle now has been quiet.
  const wroteByHandle = new Set<PartyRef>()
  for (const [party, { friend, member }] of parties) {
    if (friend?.externalIds.some((e) => observations.some((o) => o.type === "message" && o.from === `${e.provider}:${e.externalId}`))) wroteByHandle.add(party)
    const spoke = observations.filter((o) => o.from === party && o.type === "message")
    const views = friend ? (await liveImpressions(friends, living, { person: friend.id }, now)).filter((v) => !isWhereKind(v.kind)) : []
    // Another agent's world comes first: it is what there is to talk about.
    if (friend?.kind === "agent") views.sort((a, b) => Number(b.kind in WORLD) - Number(a.kind in WORLD))
    const rhythm = friend ? await living.getRhythm(friend.id) : null
    const clock = rhythm?.timeZone
      ? clockOf({ timeZone: rhythm.timeZone, basis: rhythm.timeZoneBasis!, now })
      : undefined
    const name = friend?.name ?? member?.displayName ?? member?.externalId ?? party
    promises.push(...views.filter(promised).map((v) => ({ ...brief(v), to: name, zone: clock?.timeZone, about: `person ${JSON.stringify(friend!.id)}` })))
    const soon = (v: ImpressionView) => dueSoon(v, now, clock?.timeZone)
    const known = views.filter((v) => !promised(v))
    const shown = [...known.filter(soon), ...known.filter((v) => !soon(v))].slice(0, TOLD)
    const left = known.length - shown.filter((v) => told(v) === v.text).length
    if (left > 0) untold.set(friend!.id, left)
    const entry: PerceivedMember = {
      party,
      name,
      ...(friend ? { friendId: friend.id, trust: friend.trustLevel ?? "stranger", ...(isHearsay(friend) ? { trustByDefault: true as const } : {}), kind: friend.kind ?? "human" } : {}),
      ...(!friend && member ? { trust: "stranger" as const, kind: member.kind ?? (member.provider === "a2a-agent" ? "agent" : "human") } : {}),
      ...(spoke.length > 0 ? { lastSpokeAt: spoke[spoke.length - 1].at } : {}),
      ...(clock ? { clock } : {}),
      impressions: known.slice(0, SHOWN).map(brief),
    }
    members.push(entry)
    // Those that stay come first, so the line still reads when the rest is left out.
    const stays = (v: ImpressionView) => soon(v) || v.kind === "norm"
    about.set(entry, [...shown.filter(stays), ...shown.filter((v) => !stays(v))].map((v, n) => ({
      text: `${n === 0 ? ": " : "; "}${line({ ...v, text: told(v) }, now, clock?.timeZone)}`,
      ...(stays(v) ? {} : CAN_WAIT),
    })))
  }
  members.sort((a, b) => (b.lastSpokeAt ?? "").localeCompare(a.lastSpokeAt ?? ""))
  const namesByParty = new Map<string, string>(members.map((m) => [m.party, m.name]))
  for (const o of observations) for (const party of [o.from, ...(o.to ?? [])]) {
    if (party !== AGENT && !namesByParty.has(party)) namesByParty.set(party, (await friends.get(party))?.name ?? party)
  }
  const nameOf = (party: string) => party === AGENT ? "you" : namesByParty.get(party)!

  const roomViews = await liveImpressions(friends, living, { room: roomId }, now)
  const norms = roomViews.filter((v) => v.kind === "norm").map(brief)
  const otherViews = roomViews.filter((v) => v.kind !== "norm" && v.kind !== "limit" && !promised(v))
  const roomLimits = roomViews.filter((v) => v.kind === "limit")
  const roomImpressions = [...roomLimits, ...otherViews.slice(0, SHOWN)].map(brief)
  const current = turn(observations, input.self, log?.kind, now)
  const pace = tempo(observations, now)
  const landing = agentLanding(observations, input.self, log?.kind)
  const roomClock = clockForRoom(log?.timeZone, members, observations, now)
  const room = { id: roomId, ...(log?.name ? { name: log.name } : {}), kind: log?.kind ?? "group", ...(roomClock ? { clock: roomClock } : {}) }
  promises.push(...roomViews.filter(promised).map((v) => ({ ...brief(v), to: room.kind === "group" ? "this room" : room.name ?? "this chat", zone: roomClock?.timeZone, about: `room ${JSON.stringify(roomId)}` })))
  // Someone the room knows by two handles is there twice, with the same promises.
  promises = [...new Map(promises.map((promise) => [promise.id, promise])).values()]
  promises.sort((a, b) => (a.dueAt ?? "\uffff").localeCompare(b.dueAt ?? "\uffff"))

  const around = await whereaboutsAround(friends, living, { memberIds: members.flatMap((m) => (m.friendId ? [m.friendId] : [])), observations, now, direct: room.kind === "direct", ...(log?.roster ? { rosterRoom: roomId } : {}) })
  const physical = touchesPhysical(observations)
  const names = await nameLookup(friends)
  const said = await describeWhereabouts(living, around, names, physical, now)

  const parts: PicturePart[] = []
  const push = (text: string, waits?: Omit<PicturePart, "text">) => parts.push({ text: parts.length > 0 ? `\n${text}` : text, ...waits })
  push(`Room: ${room.name ?? room.id} (${room.kind === "direct" ? "1:1" : `group, ${count(members.length, "person", "people")}${log?.roster ? "" : " known from messages or links, membership is unknown"}`})${roomClock && room.kind === "group" ? `, ${describeClock(roomClock)} there` : ""}. People concerned can ask to see impressions.`)
  push(
    `Pace: ${count(pace.messagesLastHour, "message")} in the last hour; you said ${pace.agentShare.agent} of the last ${pace.agentShare.of}` +
      (pace.share && pace.share !== "usual" ? ` (${pace.share === "more" ? "more" : "quieter"} than usual for you here).` : ".") +
      (landing.ignored > 0 ? ` ${landing.ignored} of your recent messages got no direct reply.` : "") +
      (landing.reactions.length > 0 ? ` Reactions to you: ${landing.reactions.join(" ")}.` : ""),
  )
  const soon = (v: { dueAt?: string }) => dueSoon(v, now, roomClock?.timeZone)
  const comingUp = norms.filter((norm) => norm.everyDays && soon(norm))
  const settled = norms.filter((norm) => !comingUp.includes(norm) && (norm.band === "strong" || norm.basis === "stated"))
  const shownNorms = [...comingUp, ...settled].slice(0, SHOWN)
  for (const norm of shownNorms) push(`Norm (${line(norm, now, roomClock?.timeZone)})`)
  const moreNorms = norms.filter((norm) => !shownNorms.includes(norm))
  for (const item of roomLimits) {
    const zone = roomClock?.timeZone ?? await zoneOf(living, { room: roomId }, item.saidBy)
    push(`About the room, ${item.saidBy ? "" : "setter unknown; "}${item.holds === "later" ? "next: " : ""}${await describeImpression(item, names, now, zone, "time")}.`)
  }
  const shownOther = otherViews.filter((v) => v.band !== "faint" || v.basis === "stated" || soon(v)).slice(0, SHOWN)
  for (const item of shownOther) push(`About the room (${line(item, now, roomClock?.timeZone)})`, soon(item) ? undefined : CAN_WAIT)
  const more = [countMore("norm", moreNorms), countMore("impression", otherViews.filter((v) => !shownOther.includes(v)))].filter((part) => part !== "")
  if (more.length > 0) push(`${more.join(" and ")}: call impressions with room ${JSON.stringify(roomId)}.`)
  const duePromises = promises.filter((promise) => dueSoon(promise, now, promise.zone))
  const shownPromises = duePromises.slice(0, DUE_SHOWN)
  for (const { id, to, text: what, zone, ...item } of shownPromises) {
    push(`You promised ${to} (${describeDue(item, now, zone)}): ${what} (observe followed_up with impressionId ${id} when done)`)
  }
  const morePromises = promises.filter((promise) => !shownPromises.includes(promise))
  if (morePromises.length > 0) {
    const due = duePromises.length - shownPromises.length
    const calls = tally(morePromises.map(({ about }) => about)).map(([about, n]) => `${about} (${n})`)
    push(`${count(morePromises.length, "more promise")}, ${due > 0 ? `${due} of them due` : "none due within a day"}: call impressions with ${calls.join(" and ")}.`)
  }
  const nowLine = describeNow(current, nameOf, now, room.kind, observations.filter((o) => o.type === "message").at(-1)?.id)
  if (nowLine) push(nowLine)
  for (const member of members) {
    const quiet = log?.roster && !member.lastSpokeAt && !wroteByHandle.has(member.party)
    push(`${member.name}${member.trust ? ` (${member.trust}${member.trustByDefault ? " by default, nobody chose it" : ""})` : ""}${quiet ? ", no recent message" : ""}${member.clock ? `, ${describeClock(member.clock)}` : ""}`)
    parts.push(...about.get(member)!)
  }
  if (untold.size > 0) {
    const calls = [...untold].map(([id, n]) => `person ${JSON.stringify(id)} (${n})`)
    push(`${count([...untold.values()].reduce((sum, n) => sum + n, 0), "thing")} about people not shown in full: call impressions with ${calls.join(" and ")}.`)
  }

  if (said.where.length > 0) push(["Who is where now (for anything physical):", ...said.where].join("\n"), physical ? undefined : { waits: "where", count: said.where.length })
  for (const limit of said.limits) push(limit)

  emitNervesEvent({ component: "friends", event: "friends.perceived", message: "perceived a room", meta: { members: members.length, speak: current.speak?.verdict ?? "none" } })

  return {
    ok: true,
    room,
    members,
    now: {
      ...(current.lastSpeaker ? { lastSpeaker: current.lastSpeaker } : {}),
      ...(current.addressing ? { addressing: current.addressing } : {}),
      addressedTo: current.addressedTo,
      yourTurn: current.owed.length > 0,
      owed: current.owed.map((o) => ({ observationId: o.id, from: o.from, ...(o.text?.trim() ? { quote: o.text } : {}), ageSeconds: secondsSince(o.at, now) })),
      ...(current.speak ? { speak: current.speak } : {}),
    },
    tempo: pace,
    landing,
    norms,
    roomImpressions: roomImpressions,
    promises: promises.map(({ zone: _zone, about: _about, ...promise }) => promise),
    whereabouts: around,
    physical,
    dreamDue: dreamDue(await living.getState(), now),
    text: parts.map((part) => part.text).join(""),
    ...(input.parts ? { parts } : {}),
  }
}

/** The "Now:" line: what just happened and what to do about it. Every case ends in an action. The newest message isn't quoted, because the turn has it. */
function describeNow(current: Turn, nameOf: (party: string) => string, now: Date, kind: RoomKind, newest?: string): string | undefined {
  const speak = current.speak
  if (!speak) return undefined
  const speaker = nameOf(current.lastSpeaker!)
  const to = current.addressedTo.filter((party) => party !== AGENT).map(nameOf)
  switch (speak.verdict) {
    case "answer": {
      const owed = current.owed.map((o) => `${nameOf(o.from)} ${o.text?.includes("?") ? "asked" : "wrote to"} you ${ago(secondsSince(o.at, now))}${o.id !== newest && o.text?.trim() ? ` ("${o.text}")` : ""}`)
      return `Now: owed by you: ${owed.join("; ")}. Answer, or rest with a reason.`
    }
    case "wait":
      // Nobody owes the next line in a 1:1 chat: either side may keep it going, so silence is a choice, not a turn.
      if (kind === "direct" && speak.why !== "someone_else") {
        const last = speak.why === "you_spoke_last" ? "you spoke last" : `you chose to stay quiet after ${speaker}`
        return `Now: ${last}. It's as much yours to keep going: write if there's something you want to tell or ask.`
      }
      if (speak.why === "you_spoke_last") return `Now: you spoke last${to.length > 0 ? `, to ${to.join(" and ")}` : ""}. Wait for a reply.`
      if (speak.why === "you_rested") return `Now: you chose to stay quiet after ${speaker}. Wait until someone brings you in.`
      return `Now: ${speaker} spoke to ${to.join(" and ")}, not you. Let them answer.`
    case "hold_back":
      if (speak.why === "mid_exchange") return `Now: ${speak.between!.map(nameOf).join(" and ")} are mid-exchange. Hold back unless you'd add something no one else will.`
      if (speak.why === "saying_more_than_usual") return `Now: ${speaker} spoke to the room, and you've said more than usual here. Hold back.`
      return `Now: ${speaker} spoke to the room, and your recent messages have had no direct reply. Speak less until someone brings you in.`
    case "may":
      return `Now: ${speaker} spoke to the room. Speak only if you'd add something no one else will.`
  }
}

/** "1 message", "2 messages", "1 person", "3 people". */
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** "3 more norms (1 strong, 2 faint)", or nothing. */
function countMore(one: string, items: readonly Pick<ImpressionView, "band">[]): string {
  if (items.length === 0) return ""
  return `${count(items.length, `more ${one}`)} (${tally(items.map(({ band }) => band)).map(([band, n]) => `${n} ${band}`).join(", ")})`
}

/** A full stop after one of these, or after a number that starts a list, doesn't end a sentence. */
const SHORT_FORM = /(?:^\d+|(?<![\p{L}\p{N}])(?:\p{L}|dr|mrs?|ms|st|prof|gen|rev|jr|sr|mt|vs|etc|approx|no|ext|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|mon|tues?|wed|thurs?|fri|sat|sun|hrs?|mins?|max|incl|excl|dept|apt|ave|rd|inc|ltd|co))$/iu

/** What the text says of an impression: its first sentence, marked when there is more. A norm is always whole. */
function told({ kind, text }: Pick<ImpressionView, "kind" | "text">): string {
  if (kind === "norm") return text
  const all = text.trim()
  for (const end of all.matchAll(/(?<!\.)\.(?=\s+\p{Ll})|\.["'”’)\]]*(?=\s+[^\s\p{Ll}\p{P}\p{S}])|[!?]["'”’)\]]*(?=\s+[^\s\p{Ll}\p{N}\p{P}\p{S}])|[。！？।](?!["'”’」』（）。！？।])(?=.)|(?=\n)/gsu)) {
    if (end[0].startsWith(".") && SHORT_FORM.test(all.slice(0, end.index))) continue
    return `${all.slice(0, end.index)}${end[0]}…`
  }
  return text
}

/** How many there are of each, in the order first met. */
function tally(items: readonly string[]): [string, number][] {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1)
  return [...counts]
}

/** The room's clock: its stated zone, else the zone most of its members share, else one guessed from its messages. */
function clockForRoom(stated: string | undefined, members: readonly PerceivedMember[], observations: readonly { type: string; at: string }[], now: Date): Clock | undefined {
  const shared = sharedZone(members.map((member) => member.clock?.timeZone))
  const timeZone = stated ?? shared ?? busyZone(observations)
  if (!timeZone) return undefined
  return clockOf({ timeZone, basis: stated || (shared && members.find((m) => m.clock?.timeZone === shared)?.clock?.basis === "stated") ? "stated" : "inferred", now })
}
