// Who is where, who they are to each other, and the limits people set: the part of perceive that answers "who can
// physically get to it right now?". Everyone around the room gets a line, unknowns included, so silence never reads as
// "nobody's there". A limit is only ever the quote its speaker gave; nothing here turns it into where someone is or
// whether they can be reached.
import type { FriendStore } from "../store"
import type { FriendRecord } from "../types"
import { clockOf, describeClock } from "./clock"
import type { Clock } from "./clock"
import { describeImpression, liveImpressions, zoneOf } from "./impressions"
import type { ImpressionView } from "./impressions"
import { followUpPastDue, upcoming } from "./math"
import { dueZone } from "./room-clock"
import type { LivingStore } from "./store"
import type { Impression, Observation } from "./types"
import { view } from "./impressions"

/** Agents have no body to be anywhere: a record marked agent, or one reached over agent-to-agent. */
function isAgent(friend: FriendRecord): boolean {
  return friend.kind === "agent" || friend.externalIds.some((ext) => ext.provider.startsWith("a2a"))
}

const TRUST_RANK: Record<string, number> = { family: 3, friend: 2, acquaintance: 1 }

export interface PersonWhereabouts {
  friendId: string
  name: string
  /** In the room, or around it: related to someone in it, or named in it. */
  present: boolean
  /** Named in the room's recent messages. */
  named: boolean
  /** Something is known about where they are, but not from anyone in this room: leave them out here. */
  hidden: boolean
  /** Where they are now, when anyone said or shared it. */
  where?: ImpressionView
  /** Where they last were, in place of `where`, when they were in transit and have likely moved on. */
  lastKnown?: ImpressionView
  /** Where they will be next, when someone said so ahead of time. */
  next?: ImpressionView
  relations: ImpressionView[]
  limits: ImpressionView[]
  /** The zone their own device reported, when a sense did. */
  deviceTimeZone?: string
  clock?: Clock
}

/** Words that mean something in the conversation needs a body somewhere. */
const PHYSICAL =
  /\b(home|house|apartment|physically|in person|unplug|plug(?:ged)? in|restart|reboot|power(?:ed)?|froze|frozen|freez\w*|stuck|unresponsive|mini|router|wi-?fi|modem|cable|door|doorbell|package|deliver\w*|pick(?:ed)? up|drop(?:ped)? off|keys?|lock(?:ed)?|leak\w*|heater|thermostat|plumber|electrician|feed|walk the dog|water the|garage|mail(?:box)?|button|screen)\b/i

/** Whether a text names someone, as a whole word; anywhere in it for scripts that don't set words apart. */
export function names(text: string, name: string): boolean {
  const edge = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u.test(name) ? "" : "[\\p{L}\\p{N}_]"
  const word = name.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(edge ? `(?<!${edge})${word}(?!${edge})` : word, "iu").test(text.normalize("NFC"))
}

/** Whether a text names someone by their full or first name. */
export function namesFriend(text: string, { name }: Pick<FriendRecord, "name">): boolean {
  // A record read from a file can lack a name.
  return Boolean(name) && [name, name.split(" ")[0]].some((part) => part !== "" && names(text, part))
}

/** Whether the room's recent messages touch something physical. */
export function touchesPhysical(observations: readonly Observation[], window = 10): boolean {
  return observations
    .filter((o) => o.type === "message" && o.text)
    .slice(-window)
    .some((o) => PHYSICAL.test(o.text!))
}

export { isWhereKind } from "./kinds"
import { isTransit, isWhereKind } from "./kinds"

/** When a whereabouts was last true: a span counts from its start. */
const sinceOf = (item: ImpressionView) => (item.validFrom && item.validFrom > item.lastConfirmedAt ? item.validFrom : item.lastConfirmedAt)

/** Everyone around a room: its members, people one relation away from them, and people named in its recent messages.
 * Something someone else said about a person shows only when the teller or that person is in the room. */
export async function whereaboutsAround(
  friends: FriendStore,
  living: LivingStore,
  input: { memberIds: readonly string[]; observations: readonly Observation[]; now: Date; direct: boolean; rosterRoom?: string },
): Promise<PersonWhereabouts[]> {
  const { now } = input
  const members = new Set(input.memberIds)
  const around = new Set(input.memberIds)
  const all: Impression[] = await living.listImpressions()
  for (const impression of all) {
    if (input.rosterRoom) continue
    if (impression.kind !== "relation" || !("person" in impression.about) || !impression.with) continue
    if (!visible(impression, impression.about.person, members, input.direct)) continue
    if (members.has(impression.about.person)) around.add(impression.with)
    if (members.has(impression.with)) around.add(impression.about.person)
  }
  const named = new Set<string>()
  const everyone: FriendRecord[] = (await friends.listAll?.()) ?? []
  const recent = input.observations.filter((o) => o.type === "message" && o.text).slice(-10).map((o) => o.text!).join("\n")
  const plans: Impression[] = []
  if (input.rosterRoom) {
    for (const item of all) {
      if (item.kind !== "follow_up" || item.doneAt || item.over ||
        !(("room" in item.about && item.about.room === input.rosterRoom) || item.evidence.some((e) => e.room === input.rosterRoom))) continue
      const zone = (await dueZone(friends, living, item.about, item.saidBy)) ?? "UTC"
      if (!followUpPastDue(item, now, zone)) plans.push(item)
    }
  }
  for (const plan of plans) if ("person" in plan.about) around.add(plan.about.person)
  const relevantText = [recent, ...plans.map((plan) => plan.text)].join("\n")
  // A name can sit on several records (a stray "theo" beside Theo): it names the one trusted most.
  const byName = new Map<string, FriendRecord>()
  for (const friend of everyone) {
    if (isAgent(friend) || friend.name.length < 3 || /^(unknown|\+?\d)/i.test(friend.name)) continue
    if (!names(relevantText, friend.name)) continue
    const key = friend.name.toLowerCase()
    const seen = byName.get(key)
    if (!seen || (members.has(friend.id) && !members.has(seen.id)) || (members.has(friend.id) === members.has(seen.id) && (TRUST_RANK[friend.trustLevel ?? ""] ?? 0) > (TRUST_RANK[seen.trustLevel ?? ""] ?? 0))) byName.set(key, friend)
  }
  for (const friend of byName.values()) {
    around.add(friend.id)
    if (names(recent, friend.name)) named.add(friend.id)
  }

  const out: PersonWhereabouts[] = []
  for (const id of around) {
    const friend = await friends.get(id)
    if (!friend || isAgent(friend)) continue
    const known = (await liveImpressions(friends, living, { person: id }, now)).filter((item) => isWhereKind(item.kind))
    const shown = known.filter((item) => visible(item, id, members, input.direct))
    // Setting off ends whatever was said before it, and anything said since ends that. Otherwise a trip in its span
    // outranks the home base, whichever was said last, and then the latest wins.
    const places = shown
      .filter((item) => item.kind === "whereabouts")
      .sort((a, b) => sinceOf(b).localeCompare(sinceOf(a)))
    const left = places.findIndex(isTransit)
    const since = left < 0 ? places : places.slice(0, left || 1)
    const place = since.find((item) => item.validUntil) ?? since[0]
    const later = (await living.getImpressions({ person: id }))
      .filter((item) => item.kind === "whereabouts" && upcoming(item, now) && visible(item, id, members, input.direct))
      .sort((a, b) => a.validFrom!.localeCompare(b.validFrom!))
      .map((item) => view(item, now))
    const rhythm = await living.getRhythm(id)
    const clock = rhythm?.timeZone
      ? clockOf({ timeZone: rhythm.timeZone, basis: rhythm.timeZoneBasis!, now })
      : undefined
    out.push({
      friendId: id,
      name: friend.name,
      present: members.has(id),
      named: named.has(id),
      hidden: known.some((item) => item.kind === "whereabouts") && !shown.some((item) => item.kind === "whereabouts"),
      ...(place ? { [place.movedOn ? "lastKnown" : "where"]: place } : {}),
      ...(later[0] ? { next: later[0] } : {}),
      relations: shown.filter((item) => item.kind === "relation"),
      limits: shown.filter((item) => item.kind === "limit"),
      // Their own clock is theirs: shown only where they are.
      ...(members.has(id) && rhythm?.timeZone && rhythm.timeZoneSource === "sense" ? { deviceTimeZone: rhythm.timeZone } : {}),
      ...(members.has(id) && clock ? { clock } : {}),
    })
  }
  return out.sort((a, b) => Number(b.present) - Number(a.present) || a.name.localeCompare(b.name))
}

/** Shown when the person it is about is in the room, or whoever said it is; what you noted yourself, in a 1:1. */
function visible(item: { saidBy?: string }, subject: string, members: ReadonlySet<string>, direct: boolean): boolean {
  return members.has(subject) || (item.saidBy ? members.has(item.saidBy) : direct)
}

/** "Who is where now", and every limit in its speaker's words. A person gets a line when something about where they
 * are can be said here; when the talk is physical, everyone does, an unknown as "isn't known; ask" so silence never
 * reads as "nobody's there". Someone whose whereabouts came from people not in the room is left out, so the line never
 * claims it isn't known. */
export async function describeWhereabouts(living: LivingStore, people: readonly PersonWhereabouts[], names: (id: string) => Promise<string>, physical: boolean, now: Date): Promise<{ where: string[]; limits: string[] }> {
  const where: string[] = []
  const limits: string[] = []
  for (const person of people) {
    const line = async (item: ImpressionView) => describeImpression(item, names, now, await zoneOf(living, { person: person.friendId }, item.saidBy))
    for (const limit of person.limits) limits.push(`About ${person.name}, ${await line(limit)}.`)
    const place = person.where ?? person.lastKnown
    if (person.hidden || !(place || person.next || person.relations.length > 0 || physical)) continue
    const parts: string[] = []
    const relations = await Promise.all(person.relations.map((item) => describeImpression({ ...item, with: undefined }, names, now)))
    const who = `${person.name}${relations.length > 0 ? `, ${relations.join("; ")}` : ""}`
    if (place) parts.push(await line(place))
    else parts.push("where they are isn't known; ask")
    if (person.next) parts.push(`next: ${await line(person.next)}`)
    if (person.deviceTimeZone) parts.push(`their phone says ${person.deviceTimeZone}`)
    if (person.clock) parts.push(`${describeClock(person.clock)} there`)
    where.push(`- ${who}: ${parts.join("; ")}.`)
  }
  return { where, limits }
}
