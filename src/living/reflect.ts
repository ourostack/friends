// Reflection turns observations into impressions, at two speeds. A quick pass reads one room right after it goes quiet,
// with a cheap model. A deep pass ("dreaming") reads everything with a stronger model: it consolidates duplicates,
// reconciles contradictions and lets faded impressions go. friends never owns a model: the harness passes a `think`
// callback (or the MCP client answers sampling requests), and with neither, reflect hands the brief back so the agent
// can think it through itself and return its proposals.
//
// The model only proposes. friends checks every proposal against the record before applying it: the subject must be a
// known person or an observed room, evidence must point at real observations, and an impression is "said outright"
// only when the evidence is the person themselves speaking. Reflection never writes a friend record, so it never
// touches trust.

import { emitNervesEvent } from "../observability"
import type { FriendStore } from "../store"
import { evidenceOf, IMPRESSION_KINDS, apart, ofTheirs, ranOut, speakerZone, wholeDay, zoneOf, isImpressionKind, newImpression, sameText, TELLS_ABOUT_OTHERS, promised, view, withEvidence } from "./impressions"
import { endingOf, secretOf, topicOf } from "./kinds"
import { dayIn, endOfDay } from "./clock"
import { latest } from "./join"
import { isWhereKind, namesFriend } from "./whereabouts"
import { closedLately, confirm, contradict, dueDay, dueTime, lapsed, lastSaid, limitHolds, limitOver, strengthAt, upcoming, LIVING_MATH } from "./math"
import { describeEvery, nextDreamAt, parseEvery } from "./rhythm"
import { dueZone } from "./room-clock"
import type { LivingStore } from "./store"
import { subjectKey } from "./store"
import type { Evidence, Impression, ImpressionKind, Observation, RoomLog, Subject } from "./types"
import { AGENT, QUOTE_LIMIT } from "./types"
import { markRead, readUpTo, toldAt, waitingIn } from "./unread"

export type ThinkDepth = "quick" | "deep"

export interface ThinkRequest {
  depth: ThinkDepth
  system: string
  prompt: string
  maxTokens: number
}

/** The harness's model lane: quick is a cheap model, deep a stronger one. Returns the model's text, or null when it was cut off. */
export type Think = (request: ThinkRequest) => Promise<string | null>

export type Proposal =
  | { op: "add"; about: Subject; kind: ImpressionKind; text: string; topic?: string; evidence: Array<{ room: string; observationId: string }>; dueAt?: string; everyDays?: number; promised?: boolean; from?: string; until?: string; endsWhen?: string; with?: string; secret?: boolean }
  | { op: "mark"; impression: string; secret: boolean }
  | { op: "confirm" | "contradict"; impression: string; evidence: Array<{ room: string; observationId: string }> }
  | { op: "merge"; impressions: string[]; text?: string }
  | { op: "drop"; impression: string }
  | { op: "rule_out"; impression: string; limit: string }
  | { op: "end"; impressions: string[]; evidence: Array<{ room: string; observationId: string }>; met?: string }

export interface ReflectInput {
  /** The room that just went quiet. Omit for every room with new observations: a quick pass (depth quick) or dreaming. */
  room?: string
  depth?: ThinkDepth
  /** How often to dream: "6h", "1d", "90m" or "off". */
  every?: string
  /** The agent's own answer to a brief reflect handed back. */
  proposals?: unknown
  now?: Date
}

export type ReflectResult =
  | { ok: true; status: "rhythm"; every: string; nextDreamAt?: string }
  | { ok: true; status: "needs_thought"; depth: ThinkDepth; read: 0; attempts: number; system: string; prompt: string; next: string }
  | { ok: true; status: "nothing_new"; depth: ThinkDepth; room?: string }
  | {
      ok: true
      status: "reflected"
      depth: ThinkDepth
      room?: string
      applied: { added: number; confirmed: number; contradicted: number; merged: number; dropped: number; marked: number; ruledOut: number; ended: number }
      letGo: number
      rejected: Array<{ index: number; reason: string }>
      /** New observations covered by this pass's read marks. */
      read: number
      /** Items proposed, including those rejected by the checks. */
      proposed: number
      /** Model calls made by this pass; zero for the agent's own proposals. */
      attempts: number
      /** Observations no pass has read yet, in the rooms this one covered. */
      unreflected: number
      nextDreamAt?: string
    }
  | { ok: false; status: "invalid" | "not_found"; message: string }

/** How much of the log a pass reads. */
const QUICK_OBSERVATIONS = 120
/** Recheck an empty quick answer before consuming a substantial batch (#1145). */
const QUICK_EMPTY_RECHECK = 50
const DEEP_OBSERVATIONS = 400
const DEEP_IMPRESSIONS = 300
/** Read again: the newest this many that could settle a follow-up, and as many that could end a limit, so somebody who
 * writes a lot after setting a limit doesn't push out what settled a follow-up. */
const DEEP_REREAD = 100

/** Room for a pass's thinking and its answer; the harness lowers it to what its model can write. Measured 2026-12-23
 * (#980): a real quick brief needed about 1,400 tokens for the answer alone, and thinking counts too. Set by an agent
 * with plenty to spare, since only tokens the model writes cost anything. */
const MAX_TOKENS = 32_000

const SYSTEM = [
  "You keep an agent's impressions of the people and rooms it knows, the way a thoughtful friend remembers.",
  "Read the observations and the current impressions, then propose changes as a JSON array, and nothing else.",
  'Each item is one of: {"op":"add","about":{"person":id}|{"room":id},"kind":"trait|preference|norm|matters|works_on|follow_up|whereabouts|relation|limit","text":"...","topic":"a word or two","evidence":[{"room":id,"observationId":id}],"dueAt":"day or ISO time","everyDays":number,"promised":true (follow_up only),"from":"ISO","until":"ISO","endsWhen":"ending event in their words, limit only","with":"friend id, relation only","secret":true|false (limit only)}',
  '{"op":"confirm","impression":id,"evidence":[...]}, {"op":"contradict","impression":id,"evidence":[...]}, {"op":"merge","impressions":[ids],"text":"..."}, {"op":"drop","impression":id}, {"op":"mark","impression":id,"secret":true|false}, {"op":"rule_out","impression":follow_up id,"limit":limit id}, {"op":"end","impressions":[ids],"evidence":[...],"met":"the exact endsWhen that happened, only for limits with endsWhen"}.',
  "Propose only what the observations support, and cite them. Short, concrete, kind. A norm is how a room works; matters is what someone cares about; works_on is what they said they are working on now (a project, a trip, a paper), and for another agent these two are its world, so keep them current;",
  "Give a preference or a norm a topic: what it is about, in the plain word people would ask for it by (email, food, meetings). Use a topic a current impression already has when it fits. A trait or a preference is about whoever said it: never put what one person likes on another, and when someone tells you about another person, cite words that name them. A norm is only how things are done in that room (\"releases go in a thread here\"), even when one person said it once. What someone says they themselves like, such as in an email or a meal, is their preference, also when they say it in a group.",
  "Tell a rule from a remark. Something asked for once (\"skip the greeting this time\", \"not today\") is not how they always want it: add it, never confirm with it, and give until: the day it was for (2026-12-20, which lasts to the end of that day where they are; go by the day it says it was said there) or an ISO time. With no until, it holds from now on.",
  "follow_up is something to ask about later (a trip, an interview, a hard week), or something you said you would do. When your own message says you will do something later (\"I'll remind you all\", \"I'll look it up tonight\"), add that as a follow_up with promised: true, about the room when you told the room and about the person when you told one person, citing your message. It is never a norm, a trait or something they said. Leave out what you did in the same talk.",
  "dueAt is when a follow_up is due: a day (2026-12-30) or an ISO time, worked out from what was said and the day it was said. When something repeats on a fixed number of days, give everyDays (7 for every week, 14 for every other week) and make dueAt the next day it happens; a norm, a matters or a works_on can have both too, as for a class every other Thursday. Leave both out when nobody said which day. A follow_up that repeats goes on until someone calls it off: when it was only done once, or put off, add it again in the same words with its next dueAt, citing where that was said, and don't end it.",
  "Some of what you know rests on something temporary (a repair, a visit, a pause). When you add one of those, say in its text what it rests on (\"no deliveries while the lift is repaired\"), and when it stops if they gave a day. When observations say something temporary is over, go through every current impression but the follow_ups, one by one, with the words it came from and when they were said, and end in one item all that rested on it, citing where they said so. Many never name it: something stopped, switched off, skipped, held back or done differently, said in the same talk as it began, rested on it too. Leave alone what holds for another reason, what would hold anyway even if it was first said in that time, and what rests on another part that goes on; when they say only that some of it is over, end only that. Never end something because it may be over or was due to be: someone has to have said it is.",
  "A follow_up keeps to every limit under Current limits and in these observations. Before you add one, check it against each: never one to tell, ask or hint at what a limit keeps back, to the person it is kept from or in a room they are in, and never one to do what a limit asks you not to. That stands even when they asked for it or you promised it: a promise a limit rules out isn't kept, and isn't a follow_up. When part of it is allowed, write only that part and leave the rest unmentioned; when none is, write none. A follow_up a limit only delays gets a dueAt after the limit's end. A limit about one person never stops a follow_up with anyone else, such as asking whoever set it about their own news.",
  "rule_out closes a current follow_up that a current limit doesn't allow; add the allowed part, if any, as a new one. Never write a follow_up listed as ruled out again, in any words.",
  "end also closes a current follow_up that was overtaken: a newer observation shows that what it was to ask about or do was called off, settled or answered some other way, whoever said so. Cite that observation. Leave one that nobody has settled: not hearing about it, its day having passed, or its being put off settles nothing. What it asks about having happened doesn't settle it either: a visit that is over is when to ask how it went, so leave it open until someone has said how it went.",
  "Never judge anyone's worth, and never infer health, sexuality, religion or politics.",
  "whereabouts is where someone said a person is (\"I'm in Ireland till the 9th\": from/until when they gave dates; \"home in Leeds\" with no until is their home base).",
  "relation is who a person is to another (about the person, with the other's friend id, in the teller's words: \"Theo's sister; has his spare key\").",
  "limit is a limit someone set, about the person it is to be kept to with, even when someone else said it (\"don't tell Sam, it's a surprise\", said by Pat, is about Sam), and its text must be that one whole sentence in their exact words, quoted from the evidence. When those words don't say what it is about (\"don't do it again\"), give the topic (reminders). If a current limit is about the wrong person, add it again about the right one, citing where it was said. Every limit you add says secret: true when it keeps something from that person (\"don't tell her\"), false when it is only how to treat them and nothing in it or its evidence is to be kept from them (\"don't text her\"), and true when you can't tell; mark every current limit that says secret unknown. Never turn a limit into where someone is or whether they can be reached. A limit whose own words say until something happens (\"until the hold is lifted\") is over once whoever set it says that has happened: end it, citing them. When it isn't clear that it has, leave it.",
  "A limit asks you not to do or say something. A request to be told information (\"let me know your rough plan so I can relax\") is never a limit: keep it as a preference or follow_up when useful. A requirement that the next task message be the finished draft limits interim updates only until that draft arrives.",
  "When they name an event ending a limit, give endsWhen in their exact words, quoted from the evidence, alongside or instead of until. Never guess a date for an event. For each current limit with endsWhen, check whether a newer observation shows that event actually happened. Only then end it, repeating its exact endsWhen as met and citing the completion. Your own delivered draft can meet an ending about delivering a draft; it needs no later permission from the setter. A prediction, plan, uncertain report or unrelated message does not meet an ending: if unclear, leave it. Limits with different endings need separate end items. With no endsWhen, omit met and keep the existing setter-only rule for until/till limits. A limit with no ending stays.",
  "Return [] when nothing is worth remembering and no limit says secret unknown.",
].join(" ")

const DEEP_EXTRA =
  " This is the deep pass: merge duplicates, end what is over (a follow_up only once it is settled), contradict what newer observations disprove, drop what no longer holds, rule out follow-ups a current limit doesn't allow, and add follow-ups for people who have drifted."

export async function reflect(friends: FriendStore, living: LivingStore, input: ReflectInput, think?: Think): Promise<ReflectResult> {
  const now = input.now ?? new Date()

  if (input.every !== undefined) {
    const hours = typeof input.every === "string" ? parseEvery(input.every) : null
    if (hours === null) return { ok: false, status: "invalid", message: 'every must be like "6h", "1d", "90m" or "off"' }
    const state = { ...(await living.getState()), dreamEveryHours: hours }
    await living.putState(state)
    if (input.room === undefined && input.depth === undefined && input.proposals === undefined) {
      const next = nextDreamAt(state)
      return { ok: true, status: "rhythm", every: describeEvery(hours), ...(next ? { nextDreamAt: next } : {}) }
    }
  }

  const depth: ThinkDepth = input.depth ?? (input.room === undefined ? "deep" : "quick")
  if (depth !== "quick" && depth !== "deep") return { ok: false, status: "invalid", message: "depth must be quick or deep" }
  if (input.room !== undefined && (typeof input.room !== "string" || input.room.trim() === "")) {
    return { ok: false, status: "invalid", message: "room is blank: pass the room's id, or leave it out for every room" }
  }

  const brief = await buildBrief(friends, living, depth, input.room?.trim(), now)
  if ("status" in brief) return brief
  if (brief.observations === 0 && depth === "quick" && input.proposals === undefined) return { ok: true, status: "nothing_new", depth, ...(brief.room ? { room: brief.room } : {}) }

  const own = input.proposals === undefined
  const request = { depth, system: brief.system, prompt: brief.prompt, maxTokens: MAX_TOKENS }
  let attempts = own && think ? 1 : 0
  let proposals = parseProposals(own ? await think?.(request) : input.proposals)
  if (own && think && depth === "quick" && brief.observations >= QUICK_EMPTY_RECHECK && proposals?.length === 0) {
    attempts += 1
    emitNervesEvent({ component: "friends", event: "friends.reflection_retry", message: "rechecking empty proposals", meta: { depth, observations: brief.observations, proposed: 0, attempts } })
    proposals = parseProposals(await think({
      ...request,
      prompt: `${brief.prompt}\n\nYou proposed nothing for ${brief.observations} observations. Review them again against the current impressions and limits. Propose only changes supported by evidence. Return [] if none are worth remembering.`,
    }))
  }
  if (!proposals) {
    if (!own) return { ok: false, status: "invalid", message: "proposals must be a JSON array of add, confirm, contradict, merge, drop, mark, rule_out or end items" }
    for (const [id, briefedUntil] of brief.cutoff) await living.updateRoom(id, (room) => room && { ...room, briefedUntil, briefed: readUpTo(brief.logs.get(id)!, briefedUntil) })
    return {
      ok: true,
      status: "needs_thought",
      depth,
      read: 0,
      attempts,
      system: brief.system,
      prompt: brief.prompt,
      next: `${attempts === 2 ? `The model proposed nothing for ${brief.observations} observations, so it was asked once more. ` : ""}${think ? "The model's answer was cut off or wasn't a JSON array, so nothing was changed." : "No model is wired to friends."} Think it through yourself, then call reflect again with${brief.room ? ` room "${brief.room}" and` : ""} depth "${depth}" and proposals: the JSON array.`,
    }
  }

  const { justEnded, ...outcome } = await apply(friends, living, proposals, brief.logs, now)

  // Dreaming lets faded impressions go. What it just ended waits for the next one, so whatever else another copy still has
  // that rested on the same thing can end with it.
  let letGo = 0
  if (depth === "deep") {
    const all = await living.listImpressions()
    for (const impression of all) {
      if (justEnded.has(impression.id) || closedLately(impression, now) || lookBack(impression, now) || ruledOut(impression, all, now) || (!impression.doneAt && !lapsed(impression, now) && (strengthAt(impression, now) >= LIVING_MATH.faded || upcoming(impression, now)))) continue
      letGo += 1
      await living.updateImpressions(impression.about, (list) => list.filter((item) => item.id !== impression.id), "let go")
    }
  }

  // The agent's own answer covers the brief it was handed, not what has arrived since.
  let unreflected = 0
  let read = 0
  for (const log of brief.logs.values()) {
    const until = own ? brief.cutoff.get(log.id) : log.briefedUntil
    const seen = until && own ? readUpTo(log, until) : log.briefed
    let newlyRead = 0
    const room = until ? await living.updateRoom(log.id, (current) => {
      const next = markRead(current, until, seen)
      newlyRead = waitingIn(current).length - waitingIn(next).length
      return next
    }) : log
    read += newlyRead
    unreflected += waitingIn(room).length
  }
  let next: string | undefined
  if (depth === "deep") {
    const state = { ...(await living.getState()), lastDreamAt: now.toISOString() }
    await living.putState(state)
    next = nextDreamAt(state)
  }

  emitNervesEvent({ component: "friends", event: "friends.reflected", message: "reflected", meta: { depth, read, proposed: proposals.length, attempts, ...outcome.applied, rejected: outcome.rejected.length, letGo } })

  return {
    ok: true,
    status: "reflected",
    depth,
    ...(brief.room ? { room: brief.room } : {}),
    applied: outcome.applied,
    letGo,
    rejected: outcome.rejected,
    read,
    proposed: proposals.length,
    attempts,
    unreflected,
    ...(next ? { nextDreamAt: next } : {}),
  }
}

/** Whether a follow-up was closed because of a limit that still holds. */
function ruledOut(impression: Impression, all: readonly Impression[], now: Date): boolean {
  return impression.ruledOutBy !== undefined && all.some((item) => (item.id === impression.ruledOutBy || item.of === impression.ruledOutBy) && limitHolds(item, now))
}

/** Whether an impression can be ended by someone saying that what it rested on is over: what you think of a person or how
 * a room works. Follow-ups close, and where someone is, a relation and a limit have their own ways to end. */
function canEnd(impression: Pick<Impression, "kind">): boolean {
  return ofTheirs(impression.kind)
}

/** Whether it held for a while and that is over, so it is no longer anything to confirm, merge or tell. */
const ended: (impression: Impression, now: Date) => boolean = ranOut

/** Whether it ran out so lately that someone asking about its topic can still be told it held once. */
function lookBack(impression: Impression, now: Date): boolean {
  return impression.topic !== undefined && ranOut(impression, now) && !lastWord(impression) && now.getTime() - Date.parse(impression.validUntil!) < LIVING_MATH.pastDays * 86_400_000
}

/** Whether a limit's own words say it lasts until something happens. */
const saysUntil = (limit: Impression): boolean => limit.kind === "limit" && (limit.endsWhen !== undefined || /\b(?:un)?till?\b/i.test(limit.text))

/** Whose word a limit was. One about how to treat a person is theirs when nobody else is named; for one that may be a
 * secret from them, or about a room, it is nobody known. */
function setterOf(limit: Impression): string | undefined {
  return limit.saidBy ?? ("person" in limit.about && limit.secret === false ? limit.about.person : undefined)
}

/** Where someone said it is over: none for one that ran out on a day it was given. */
function lastWord(impression: Impression): Evidence | undefined {
  return impression.evidence.find((e) => e.at === impression.validUntil)
}

/** When the first words it came from were said. */
function began(impression: Impression): string {
  return impression.evidence.map((e) => e.at).sort()[0] ?? impression.formedAt
}

interface Brief {
  system: string
  prompt: string
  room?: string
  observations: number
  logs: Map<string, RoomLog>
  /** Per room, the last observation the pass read, by when it was told. */
  cutoff: Map<string, string>
}

async function buildBrief(friends: FriendStore, living: LivingStore, depth: ThinkDepth, roomId: string | undefined, now: Date): Promise<Brief | { ok: false; status: "not_found"; message: string }> {
  const logs = new Map<string, RoomLog>()
  if (roomId !== undefined) {
    const log = await living.getRoom(roomId)
    if (!log) return { ok: false, status: "not_found", message: `room '${roomId}' has no observations; call observe first` }
    logs.set(log.id, log)
  } else {
    for (const log of await living.listRooms()) logs.set(log.id, log)
  }

  const names = new Map<string, string>()
  const nameOf = async (party: string) => {
    if (party === AGENT) return "you"
    if (!names.has(party)) names.set(party, (await friends.get(party))?.name ?? party)
    return names.get(party)!
  }

  const budget = depth === "quick" ? QUICK_OBSERVATIONS : DEEP_OBSERVATIONS
  const cutoff = new Map<string, string>()
  const all = await living.listImpressions()
  const stillOpen = new Set(all.filter((item) => !item.doneAt && !lapsed(item, now)).map((item) => item.id))
  const lines: string[] = []
  const subjects: Subject[] = []
  let observations = 0
  const waiting = [...logs.values()].map((log) => ({ log, unread: waitingIn(log) })).filter(({ unread }) => unread.length > 0)
  const share = Math.max(1, Math.floor(budget / waiting.length))
  for (const { log, unread } of waiting) {
    // Those told first, and every one of the last moment read, so what's left is all after the mark.
    const until = toldAt(unread[Math.min(share, unread.length) - 1])
    const fresh = unread.filter((o) => toldAt(o) <= until).sort((a, b) => a.at.localeCompare(b.at))
    observations += fresh.length
    cutoff.set(log.id, until)
    subjects.push({ room: log.id })
    lines.push(`## Room ${JSON.stringify(log.id)}${log.name ? ` (${log.name})` : ""}, ${log.kind}`)
    for (const o of fresh) {
      if (o.from !== AGENT && !subjects.some((s) => "person" in s && s.person === o.from) && (await friends.get(o.from))) subjects.push({ person: o.from })
      const zone = (await speakerZone(living, o.from)) ?? log.timeZone
      const day = zone && dayIn(new Date(o.at), zone)
      // In the evening it can be tomorrow already in UTC, which "today" isn't.
      lines.push(`${await describe(o, nameOf, stillOpen)}${day && day !== o.at.slice(0, 10) ? ` (said on ${day} there)` : ""}`)
    }
  }

  // Someone can be told about without speaking: "don't tell Pia" needs Pia's id.
  const everyone = (await friends.listAll?.()) ?? []
  const namedIn = (text: string[]) => everyone.filter((f) => namesFriend(text.join("\n"), f))
  for (const { id } of namedIn(lines)) if (!subjects.some((s) => "person" in s && s.person === id)) subjects.push({ person: id })

  // Every limit that holds is in every brief: a follow-up can break one about someone who said nothing here.
  // So is every open follow-up that came from a room being read: anyone there can settle it (#1065).
  const open = all.filter((item) => !item.doneAt && !lapsed(item, now) && !ended(item, now) && (item.kind !== "limit" || limitHolds(item, now)))
  const here = new Set(subjects.map(subjectKey))
  const inBrief = (item: Impression) => depth === "deep" || here.has(subjectKey(item.about))
  const impressions: Impression[] = []
  if (depth === "deep") impressions.push(...open.sort((a, b) => Number(b.kind === "limit") - Number(a.kind === "limit")).slice(0, DEEP_IMPRESSIONS))
  else impressions.push(...open.filter((item) => item.kind === "limit" || inBrief(item) || (item.kind === "follow_up" && item.evidence.some((e) => logs.has(e.room)))))
  const history: string[] = []
  if (depth === "deep") {
    const followUps = impressions.filter((item) => item.kind === "follow_up")
    const untils = impressions.filter(saysUntil)
    const read = [...logs.values()].flatMap((log) => {
      const unread = new Set(waitingIn(log).map((o) => o.id))
      return log.observations.filter((o) => o.type === "message" && o.text && !unread.has(o.id)).map((o) => ({ log, o }))
    }).sort((a, b) => a.o.at.localeCompare(b.o.at))
    const settles = read.filter(({ log, o }) => followUps.some((item) => item.evidence.some((e) => e.room === log.id) && o.at > lastSaid(item))).slice(-DEEP_REREAD)
    const lifts = read.filter(({ o }) => untils.some((item) => (item.endsWhen !== undefined || o.from === setterOf(item)) && o.at > lastSaid(item))).slice(-DEEP_REREAD)
    const again = new Set([...settles, ...lifts])
    for (const { log, o } of read.filter((item) => again.has(item))) history.push(`Room ${JSON.stringify(log.id)}: ${await describe(o, nameOf, stillOpen)}`)
  }
  const aboutWhom = async (about: Subject) => ("person" in about ? `person ${JSON.stringify(about.person)} (${await nameOf(about.person)})` : `room ${JSON.stringify(about.room)}`)
  const known: string[] = []
  const limits: string[] = []
  // In the order they were said, so what came out of one talk stands together.
  for (const impression of impressions.sort((a, b) => began(a).localeCompare(began(b)))) {
    const span = [impression.validFrom && `from ${impression.validFrom}`, impression.validUntil && `until ${impression.validUntil}`, impression.endsWhen && `ends when ${JSON.stringify(impression.endsWhen)}`].filter(Boolean).join(" ")
    const list = impression.kind === "limit" ? limits : known
    // Only the words it came from say what it rests on, so a pass can tell when that is over (#1059).
    // Words from a room this pass isn't reading stay there.
    // A follow-up shows the last words it came from, since only newer ones can settle it.
    const quoted = impression.evidence.filter((e) => e.quote && logs.has(e.room))
    const source = impression.kind === "follow_up" ? quoted.at(-1) : canEnd(impression) ? quoted[0] : undefined
    const origin = source ? ` (${[`from ${JSON.stringify(source.quote)}, said ${source.at.slice(0, 16)}Z`, span && `holds ${span}`].filter(Boolean).join(", ")})` : ""
    const due = impression.dueAt ? ` [${impression.kind === "follow_up" ? "due" : "from"} ${impression.dueAt}${impression.everyDays ? `, every ${impression.everyDays} days` : ""}]` : ""
    list.push(`- ${impression.id} about ${await aboutWhom(impression.about)}: ${impression.kind}, ${promised(impression) ? "promised by you" : view(impression, now).basis}, strength ${strengthAt(impression, now).toFixed(2)}: ${impression.text}${impression.topic ? ` [topic: ${impression.topic}]` : ""}${due}${impression.kind === "limit" ? ` (${impression.saidBy ? `set by ${await nameOf(impression.saidBy)}, whose words these are, ` : ""}${span ? `holds ${span}, ` : ""}secret ${impression.secret ?? "unknown"}, said in ${JSON.stringify(impression.evidence)})` : origin}`)
  }
  const closed: string[] = []
  for (const item of all) if (ruledOut(item, all, now)) closed.push(`- about ${await aboutWhom(item.about)}: ${item.text} (ruled out by ${item.ruledOutBy})`)
  // What a quick pass ended is kept until the next deep pass, so whatever it missed can still be ended with it.
  const over: string[] = []
  for (const item of all) {
    const word = lastWord(item)
    if (word && logs.has(word.room) && inBrief(item) && ended(item, now)) over.push(`- about ${await aboutWhom(item.about)}: ${item.text} (over: ${JSON.stringify(word)})`)
  }
  for (const { id } of namedIn([...known, ...limits, ...lines])) await nameOf(id)

  const people = [...names.entries()].filter(([id]) => id !== AGENT).map(([id, name]) => `${name} = ${JSON.stringify(id)}`)
  const prompt = [
    `Now: ${now.toISOString()}.`,
    people.length > 0 ? `People (use these ids): ${people.join(", ")}.` : "",
    "# Current impressions",
    known.length > 0 ? known.join("\n") : "(none)",
    ...(closed.length > 0 ? ["# Follow-ups ruled out", closed.join("\n")] : []),
    ...(over.length > 0 ? ["# Already over: end any current impression that rested on the same thing, citing the same words", over.join("\n")] : []),
    "# Observations since the last reflection",
    lines.length > 0 ? lines.join("\n") : "(none)",
    ...(history.length > 0 ? ["# Previously reflected observations for checking open follow-ups and limits only", "These are not new observations. Use them only to check whether a follow-up was settled, or whether a limit's endsWhen or what it says it lasts until has happened, not to add or confirm impressions.", history.join("\n")] : []),
    // Last, where a cheap model still has them in mind, with who set each: "my plans" means nothing without it (#1052).
    ...(limits.length > 0 ? ["# Current limits, which every follow_up keeps to", limits.join("\n")] : []),
    // Last too, since a cheap model otherwise ends only what names the thing that is over (#1059).
    ...(impressions.some(canEnd) ? ["# Before you answer", "If someone above said that something temporary is over, take each current impression but the follow_ups in turn, the vaguest ones too: did it start with that? Then its id goes in end."] : []),
    ...(impressions.some((item) => item.kind === "follow_up") ? ["# Follow-ups before you answer", "Take each current follow_up in turn: did anyone above call it off, already tell what it was to ask, or already do what it was to do? Then its id goes in end, citing them. If what it asks about has only happened, or was put off, leave it. One that repeats ends only when it was called off for good: done once, it is added again with its next dueAt."] : []),
  ]
    .filter(Boolean)
    .join("\n")

  return {
    system: SYSTEM + (depth === "deep" ? DEEP_EXTRA : ""),
    prompt,
    ...(roomId !== undefined ? { room: roomId } : {}),
    observations,
    logs,
    cutoff,
  }
}

async function describe(o: Observation, nameOf: (party: string) => Promise<string>, stillOpen: ReadonlySet<string>): Promise<string> {
  const from = await nameOf(o.from)
  const to = o.to && o.to.length > 0 ? ` to ${(await Promise.all(o.to.map(nameOf))).join(", ")}` : ""
  const reply = o.replyTo ? ` (reply to ${o.replyTo})` : ""
  const said = o.text ? `: ${JSON.stringify(o.text)}` : ""
  const signals = o.signals && o.signals.length > 0 ? ` [${o.signals.join(", ")}]` : ""
  const closed = stillOpen.has(o.impressionId ?? "") ? "tried to close, though it is still open," : "closed"
  switch (o.type) {
    case "reaction":
      return `${o.id} ${o.at} ${from} reacted ${o.reaction}${reply}`
    case "rest":
      return `${o.id} ${o.at} you chose to stay quiet`
    case "followed_up":
      return `${o.id} ${o.at} you followed up on ${o.impressionId}`
    case "ruled_out":
      return `${o.id} ${o.at} you ${closed} ${o.impressionId}, ruled out by ${o.limitId}`
    case "overtaken":
      return `${o.id} ${o.at} you ${closed} ${o.impressionId}, settled some other way${reply}${said}`
    default:
      return `${o.id} ${o.at} ${from}${to}${reply}${said}${signals}`
  }
}

/** The proposals out of a model's reply: the first JSON array in it, or an array given directly. */
export function parseProposals(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== "string") return null
  const start = raw.indexOf("[")
  const end = raw.lastIndexOf("]")
  if (start === -1 || end < start) return null
  try {
    // Text that starts with [ and ends with ] parses only to an array.
    return JSON.parse(raw.slice(start, end + 1)) as unknown[]
  } catch {
    return null
  }
}

async function apply(friends: FriendStore, living: LivingStore, proposals: unknown[], logs: Map<string, RoomLog>, now: Date) {
  const applied = { added: 0, confirmed: 0, contradicted: 0, merged: 0, dropped: 0, marked: 0, ruledOut: 0, ended: 0 }
  const rejected: Array<{ index: number; reason: string }> = []
  const justEnded = new Set<string>()
  const all = new Map((await living.listImpressions()).map((impression) => [impression.id, impression]))

  const evidenceFor = async (raw: unknown): Promise<{ evidence: Evidence[]; speakers: Set<string>; speakerOf: Map<Evidence, string> }> => {
    const evidence: Evidence[] = []
    const speakers = new Set<string>()
    const speakerOf = new Map<Evidence, string>()
    for (const item of Array.isArray(raw) ? raw : []) {
      const { room, observationId } = (item ?? {}) as { room?: unknown; observationId?: unknown }
      if (typeof room !== "string" || typeof observationId !== "string") continue
      const log = logs.get(room) ?? (await living.getRoom(room))
      const o = log?.observations.find((x) => x.id === observationId)
      if (!o) continue
      speakers.add(o.from)
      const cited = evidenceOf(room, o)
      evidence.push(cited)
      speakerOf.set(cited, o.from)
    }
    return { evidence: evidence.sort((a, b) => a.at.localeCompare(b.at)), speakers, speakerOf }
  }

  /** Whether the words can say what this person likes: they spoke, or someone named them. */
  const theirs = async (person: string, evidence: readonly Evidence[], speakers: ReadonlySet<string>) => {
    if (speakers.has(person) || [...speakers].every((speaker) => speaker === AGENT)) return true
    const friend = await friends.get(person)
    return friend !== null && evidence.some((e) => e.quote !== undefined && namesFriend(e.quote, friend))
  }

  const update = async (subject: Subject, change: (list: Impression[]) => Impression[]) => {
    const list = await living.updateImpressions(subject, change, "let go")
    for (const impression of list) all.set(impression.id, impression)
  }

  for (const [index, raw] of proposals.entries()) {
    const p = (raw ?? {}) as Record<string, unknown>
    const reject = (reason: string) => rejected.push({ index, reason })
    if (p.op === "add") {
      const about = p.about as Record<string, unknown> | undefined
      const subject: Subject | null =
        typeof about?.person === "string" ? { person: (await friends.get(about.person))?.id ?? about.person } : typeof about?.room === "string" ? { room: about.room } : null
      if (!subject) { reject("about must be { person } or { room }"); continue }
      if ("person" in subject ? !(await friends.get(subject.person)) : !(logs.has(subject.room) || (await living.getRoom(subject.room)))) {
        reject(`no ${subjectKey(subject).replace(":", " ")} is known`)
        continue
      }
      if (!isImpressionKind(p.kind)) { reject(`kind must be ${IMPRESSION_KINDS.join(", ")}`); continue }
      const text = typeof p.text === "string" ? p.text.trim().slice(0, QUOTE_LIMIT) : ""
      if (!text) { reject("text is empty"); continue }
      const { evidence, speakers } = await evidenceFor(p.evidence)
      if (evidence.length === 0) { reject("an impression needs evidence: observation ids from the brief"); continue }
      const due = isoTime(wholeDay(p.dueAt) ?? p.dueAt)
      // A day copied back from the brief is still a day.
      const dueAt = due && !wholeDay(p.dueAt) && p.dueAt !== due ? dueTime(due) : due
      const kind = p.kind
      const endsWhen = endingOf(p.endsWhen)
      if (p.endsWhen !== undefined && (kind !== "limit" || !endsWhen)) { reject(`endsWhen is only for a limit and must be its ending event in their words, 1 to ${QUOTE_LIMIT} characters`); continue }
      const teller = speakers.size === 1 ? [...speakers][0] : undefined
      // Said outright only when the person themselves is the one speaking in every cited observation, or, for where
      // someone is, who they are to someone and their limits, when one person said it who may tell about others.
      const trusted = teller !== undefined && teller !== AGENT && TELLS_ABOUT_OTHERS.has((await friends.get(teller))?.trustLevel ?? "")
      const stated = kind !== "follow_up" && "person" in subject && ([...speakers].every((s) => s === subject.person) || (isWhereKind(kind) && trusted))
      if (LIKES.has(kind) && "person" in subject && !(await theirs(subject.person, evidence, speakers))) { reject(OTHERS_WORDS); continue }
      const extra: Partial<Impression> = {}
      const topic = topicOf(p.topic)
      if (topic) extra.topic = topic
      // Its own message has to say so: a plan can't call itself a promise.
      const own = kind === "follow_up" && p.promised === true && speakers.has(AGENT)
      if (own) extra.saidBy = AGENT
      const everyDays = REPEATS.has(kind) && dueAt && Number.isInteger(p.everyDays) && (p.everyDays as number) >= 1 && (p.everyDays as number) <= 366 ? (p.everyDays as number) : undefined
      if (dueAt && (everyDays || kind === "follow_up")) extra.dueAt = dueAt
      if (everyDays) extra.everyDays = everyDays
      let finalText = text
      if (isWhereKind(kind)) {
        if (!("person" in subject)) { reject(`${kind} is about a person`); continue }
        if (!stated) { reject(`a ${kind} needs one person who said it, cited: the person themselves, or someone trusted as friend or family`); continue }
        extra.saidBy = teller
        const from = isoTime(p.from)
        // "until the 9th" means through the 9th, as it does in correct.
        const day = wholeDay(p.until)
        const end = isoTime(p.until)
        const until = end && day ? endOfDay(day, (await zoneOf(living, subject, teller)) ?? "UTC") : end
        if (from) extra.validFrom = from
        if (until) extra.validUntil = until
        if (kind === "whereabouts") extra.source = "said"
      }
      if (canEnd({ kind })) {
        const from = isoTime(p.from)
        let until = isoTime(p.until)
        // Without its end, a remark would be how they always want it.
        if (p.until && !until) { reject("until must be an ISO time or day, such as 2026-12-22"); continue }
        const zone = (await zoneOf(living, subject, teller)) ?? "UTC"
        const day = wholeDay(p.until)
        if (day) until = endOfDay(day, zone)
        // A remark holds for the day it was made at least. An end at the moment it was said would read as someone saying it's over.
        const last = evidence.at(-1)!.at
        if (until && until <= last) until = endOfDay(dayIn(new Date(last), zone), zone)
        if (until) extra.validUntil = until
        if (from && !(until && until <= from)) extra.validFrom = from
      }
      if (kind === "relation") {
        const other = typeof p.with === "string" ? await friends.get(p.with) : null
        if (!other) { reject("a relation needs with: the other person's friend id"); continue }
        extra.with = other.id
      }
      if (kind === "limit") {
        const said = wholeSentence(text, evidence)
        if (!said) { reject("a limit must be a whole sentence someone said, in their exact words, quoted from the evidence"); continue }
        finalText = said
        if (endsWhen) {
          if (!evidence.some((e) => e.quote && e.quote.replace(/\s+/g, " ").toLowerCase().includes(endsWhen.toLowerCase()))) { reject("endsWhen must be in the person's exact words, quoted from the evidence"); continue }
          extra.endsWhen = endsWhen
        }
        const secret = secretOf(p.secret)
        if (secret !== undefined) extra.secret = secret
      }
      const zone = extra.dueAt ? await dueZone(friends, living, subject) : undefined
      const everything = [...all.values()]
      if (kind === "follow_up" && everything.some((item) => subjectKey(item.about) === subjectKey(subject) && sameText(item.text, finalText) && ruledOut(item, everything, now))) { reject("a limit that still holds rules this follow-up out"); continue }
      const shut = (item: Impression) => Boolean(item.doneAt) || lapsed(item, now) || ended(item, now) || limitOver(item, now)
      await update(subject, (list) => {
        const same = list.find((item) => item.kind === kind && item.text.toLowerCase() === finalText.toLowerCase() && !shut(item) && (kind === "follow_up" || item.saidBy === extra.saidBy) && (kind !== "limit" || item.endsWhen === extra.endsWhen || evidence.some((e) => e.at > lastSaid(item))) && !(ofTheirs(item.kind) && apart(item, extra)))
        if (same) return list.map((item) => (item === same ? withEvidence({ ...confirm(item, stated || own ? "stated" : "inferred", saidAt(kind, [item, ...evidence], now), evidence.at(-1)!.at), ...extra, ...(kind === "limit" ? { endsWhen: extra.endsWhen } : {}), ...laterDue(item, extra, evidence, zone), ...(canEnd(item) ? spanAgain(item, extra, stated, evidence) : {}), secret: secretAgain(item, extra.secret) }, evidence) : item))
        const made = newImpression({ about: subject, kind, text: finalText, basis: stated || own ? "stated" : "inferred", evidence, now: saidAt(kind, evidence, now), extra })
        // The same words from the same messages, already run out, are nothing new. Nor is a limit whoever said it has since lifted.
        const lifted = (item: Impression) => kind === "limit" && item.kind === kind && sameText(item.text, finalText) && item.over !== undefined && teller === setterOf(item) && evidence.at(-1)!.at <= item.over
        return list.some((item) => (item.id === made.id && shut(item)) || lifted(item)) ? list : [...list, made]
      })
      applied.added += 1
    } else if (p.op === "confirm" || p.op === "contradict") {
      const target = typeof p.impression === "string" ? all.get(p.impression) : undefined
      if (!target || ended(target, now)) { reject("impression is not one of the ids in the brief"); continue }
      if (p.op === "contradict" && target.kind === "limit") { reject(LIMIT_STAYS); continue }
      const { evidence, speakers } = await evidenceFor(p.evidence)
      const op = p.op
      if (evidence.length === 0) { reject(`${p.op} needs evidence: observation ids from the brief`); continue }
      if (op === "confirm" && LIKES.has(target.kind) && "person" in target.about && !(await theirs(target.about.person, evidence, speakers))) { reject(OTHERS_WORDS); continue }
      const stated = target.kind !== "follow_up" && "person" in target.about && [...speakers].every((s) => s === (target.about as { person: string }).person)
      await update(target.about, (list) =>
        list.map((item) => (item.id !== target.id ? item : withEvidence(op === "confirm" ? { ...confirm(item, stated ? "stated" : "inferred", saidAt(item.kind, [item, ...evidence], now), evidence.at(-1)!.at), secret: secretAgain(item) } : contradict(item, now), evidence))),
      )
      applied[op === "confirm" ? "confirmed" : "contradicted"] += 1
    } else if (p.op === "merge") {
      const ids = Array.isArray(p.impressions) ? p.impressions.filter((id): id is string => typeof id === "string") : []
      const items = ids.map((id) => all.get(id)).filter((item): item is Impression => item !== undefined && !item.doneAt && !ended(item, now))
      if (items.length < 2 || items.length !== ids.length) { reject("merge needs two or more impression ids from the brief"); continue }
      // The same one is kept whichever way round they are named, as two copies of the agent might.
      const [keep, ...rest] = [...items].sort((a, b) => (a.id < b.id ? -1 : 1))
      if (rest.some((item) => subjectKey(item.about) !== subjectKey(keep.about))) { reject("merge only impressions about the same person or room"); continue }
      if (items.some((item) => item.kind === "limit")) { reject(LIMIT_STAYS); continue }
      const promise = items.find(promised)
      if (promise && items.some((item) => item.kind !== "follow_up")) { reject("merge what you promised only with another follow_up"); continue }
      const text = typeof p.text === "string" && p.text.trim() ? p.text.trim().slice(0, QUOTE_LIMIT) : items[0].text
      const outright = promise ?? (keep.basis === "stated" ? keep : [keep, ...rest].find((item) => item.basis === "stated"))
      // A plan's date means nothing on what isn't one, unless it repeats.
      const dated = [...(promise ? [promise] : []), keep, ...rest].find((item) => item.dueAt && (item.everyDays || keep.kind === "follow_up"))
      const merged: Impression = {
        ...keep,
        text,
        ...(canEnd(keep) ? widestSpan(items) : {}),
        topic: keep.topic ?? items.find((item) => item.topic)?.topic,
        ...(dated ? { dueAt: dated.dueAt, everyDays: dated.everyDays, lastDueAt: dated.lastDueAt } : {}),
        ...(outright ? { basis: outright.basis, saidBy: outright.saidBy } : {}),
        strength: Math.max(...items.map((item) => strengthAt(item, now))),
        confirmations: items.reduce((sum, item) => sum + item.confirmations, 0) + rest.length,
        lastConfirmedAt: saidAt(keep.kind, items, now).toISOString(),
        saidAt: items.map(lastSaid).sort().at(-1),
        evidence: latest(items.flatMap((item) => item.evidence).sort((x, y) => x.at.localeCompare(y.at))),
      }
      const gone = new Set(rest.map((item) => item.id))
      await update(keep.about, (list) => list.filter((item) => !gone.has(item.id)).map((item) => (item.id === keep.id ? merged : item)))
      for (const id of gone) all.delete(id)
      applied.merged += 1
    } else if (p.op === "mark") {
      const target = typeof p.impression === "string" ? all.get(p.impression) : undefined
      const secret = secretOf(p.secret)
      if (target?.kind !== "limit" || target.secret !== undefined || secret === undefined) { reject("mark needs a limit whose secret is unknown, and secret: true or false"); continue }
      await update(target.about, (list) => list.map((item) => (item.id === target.id ? { ...item, secret } : item)))
      applied.marked += 1
    } else if (p.op === "drop") {
      const target = typeof p.impression === "string" ? all.get(p.impression) : undefined
      if (!target) { reject("impression is not one of the ids in the brief"); continue }
      if (promised(target) && !target.doneAt) { reject("something you promised stays until it is done, called off (end) or ruled out (rule_out)"); continue }
      if (target.basis === "stated" && target.kind !== "follow_up") { reject("something said outright stays until they correct it or ask to forget it"); continue }
      await update(target.about, (list) => list.filter((item) => item.id !== target.id))
      all.delete(target.id)
      applied.dropped += 1
    } else if (p.op === "rule_out") {
      const target = typeof p.impression === "string" ? all.get(p.impression) : undefined
      const limit = typeof p.limit === "string" ? all.get(p.limit) : undefined
      if (target?.kind !== "follow_up" || target.doneAt || !limit || !limitHolds(limit, now)) { reject("rule_out needs an open follow_up and a limit that holds, by their ids in the brief"); continue }
      await update(target.about, (list) => list.map((item) => (item.id === target.id ? { ...item, doneAt: now.toISOString(), ruledOutBy: limit.id } : item)))
      applied.ruledOut += 1
    } else if (p.op === "end") {
      const met = endingOf(p.met)
      if (p.met !== undefined && !met) { reject(`met must repeat the endsWhen that happened, 1 to ${QUOTE_LIMIT} characters`); continue }
      const ids = Array.isArray(p.impressions) ? [...new Set(p.impressions)] : []
      const { evidence, speakers, speakerOf } = await evidenceFor(p.evidence)
      if (ids.length === 0 || evidence.length === 0) { reject("end needs impression ids from the brief, and evidence: where someone said it is over"); continue }
      const over = evidence.map((e) => e.at).sort().at(-1)!
      // One "it's over" ends all that rested on it, so each is judged by itself: one that has to stay keeps none of the rest.
      for (const id of ids) {
        const target = typeof id === "string" ? all.get(id) : undefined
        if (!target || target.doneAt || ended(target, now)) { reject(`${String(id)} is not one of the ids in the brief`); continue }
        // They set the ending when they set the limit, so it takes their own later word that it has come.
        if (target.kind === "limit") {
          if (target.endsWhen !== undefined) {
            if (!met || !sameText(met, target.endsWhen)) { reject(`end needs met: ${JSON.stringify(target.endsWhen)} and evidence that this event happened; otherwise the limit stays`); continue }
            const completion = evidence.filter((e) => e.quote?.trim() && e.at > lastSaid(target) && e.at <= now.toISOString()).at(-1)
            if (!completion) { reject("the ending needs a quoted completion after the limit was set and no later than now"); continue }
            const until = target.validUntil && target.validUntil < completion.at ? target.validUntil : completion.at
            await update(target.about, (list) => list.map((item) => (item.id === id ? withEvidence({ ...item, validFrom: undefined, validFromDay: undefined, validUntil: until, validUntilDay: until === completion.at ? undefined : target.validUntilDay, over: until }, [completion]) : item)))
            justEnded.add(target.id)
            applied.ended += 1
            continue
          }
          if (met !== undefined) { reject("met is only for a limit with endsWhen; this limit needs its setter's later words"); continue }
          const setter = saysUntil(target) ? setterOf(target) : undefined
          const theirs = setter ? evidence.filter((e) => e.quote && e.at > lastSaid(target) && speakerOf.get(e) === setter).at(-1) : undefined
          if (!theirs) { reject(LIMIT_STAYS); continue }
          await update(target.about, (list) => list.map((item) => (item.id === id ? withEvidence({ ...item, validFrom: undefined, validFromDay: undefined, validUntil: theirs.at, validUntilDay: undefined, over: theirs.at }, [theirs]) : item)))
          justEnded.add(target.id)
          applied.ended += 1
          continue
        }
        if (met !== undefined) { reject("met is only for a limit with endsWhen"); continue }
        if (isWhereKind(target.kind)) { reject(`end is not for a ${target.kind}: ${id}`); continue }
        // What the agent meant to do is its own to close, whoever settled it, in words newer than any it came from.
        if (target.kind === "follow_up") {
          const settled = evidence.filter((e) => e.quote && e.at > lastSaid(target)).at(-1)
          if (!settled) { reject(`${id} came up again after those words, or they say nothing, so they can't settle it`); continue }
          await update(target.about, (list) => list.map((item) => (item.id === id ? withEvidence({ ...item, doneAt: now.toISOString(), overtakenBy: settled.observationId }, [settled]) : item)))
          justEnded.add(target.id)
          applied.ended += 1
          continue
        }
        if (over <= began(target)) { reject(`${id} began after those words, so they can't end it`); continue }
        // Said outright, it is theirs to end.
        const whose = target.saidBy ?? ("person" in target.about ? target.about.person : AGENT)
        if (target.basis === "stated" && !speakers.has(whose)) { reject(`${id} was said outright, so it stays until whoever said it says it is over`); continue }
        await update(target.about, (list) => list.map((item) => (item.id === id ? withEvidence({ ...item, validFrom: undefined, validUntil: over, over }, evidence) : item)))
        justEnded.add(target.id)
        applied.ended += 1
      }
    } else {
      reject("op must be add, confirm, contradict, merge, drop, mark, rule_out or end")
    }
  }
  return { applied, rejected, justEnded }
}

/** When evidence confirms an impression: where someone is, a relation and a limit date from when they were said, not
 * from this reflection, and never from before they were last confirmed. */
function saidAt(kind: string, sources: readonly (Evidence | Impression)[], now: Date): Date {
  return isWhereKind(kind) ? new Date(Math.max(...sources.map((s) => Date.parse("at" in s ? s.at : s.lastConfirmedAt)))) : now
}

/** Whether a limit is secret once more is cited for it: what came with it can be a secret, so only one judged not secret
 * both times stays so, and the rest wait to be marked with all of it in view. */
function secretAgain(item: Impression, again?: boolean): boolean | undefined {
  return item.secret || again || (item.secret === false && again === false ? false : undefined)
}

function isoTime(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined
}

/** What someone's words can say about whoever said them, and about nobody else they don't name. */
const LIKES: ReadonlySet<ImpressionKind> = new Set<ImpressionKind>(["preference", "trait"])

/** What can come round again: what someone does or has on, how a room works, and what the agent means to do. */
const REPEATS: ReadonlySet<ImpressionKind> = new Set<ImpressionKind>(["norm", "matters", "works_on", "follow_up"])

/** The due time of something said again: the later one, so rereading old words doesn't bring back a time already done.
 * Words newer than those can bring it forward, though not to a day already done. */
function laterDue(item: Impression, said: Partial<Impression>, evidence: readonly Evidence[], zone: string | undefined): Partial<Impression> {
  if (!item.dueAt || !said.dueAt || item.dueAt <= said.dueAt) return {}
  const done = item.lastDueAt !== undefined && dueDay(said.dueAt, zone) <= dueDay(item.lastDueAt, zone)
  return done || !evidence.some((e) => e.at > lastSaid(item)) ? { dueAt: item.dueAt, everyDays: item.everyDays } : {}
}

type Span = Pick<Impression, "validFrom" | "validUntil">

/** The span of something said again. Only their own words change the span of what they said outright. A remark doesn't end what they said they always want, but a guess that they do gives way to it. Lasting words
 * outlast a remark whichever was read first. */
function spanAgain(item: Impression, said: Span, stated: boolean, evidence: readonly Evidence[]): Span {
  if (item.basis === "stated" && !stated) return { validFrom: item.validFrom, validUntil: item.validUntil }
  if (!item.validUntil) return said.validUntil && stated && item.basis === "inferred" ? { validFrom: said.validFrom, validUntil: said.validUntil } : { validFrom: item.validFrom, validUntil: undefined }
  const others = evidence.filter((e) => !item.evidence.some((own) => own.room === e.room && own.observationId === e.observationId))
  if (!said.validUntil && others.length > 0) return { validFrom: undefined, validUntil: undefined }
  return { validFrom: said.validFrom ?? item.validFrom, validUntil: said.validUntil ?? item.validUntil }
}

/** The span of several made one: it lasts when any of them does, though a guess doesn't outlast what was said outright. */
function widestSpan(items: readonly Impression[]): Span {
  const outright = items.filter((item) => item.basis === "stated")
  const counted = outright.length > 0 ? outright : items
  const all = (key: keyof Span) => (counted.every((item) => item[key]) ? counted.map((item) => item[key]!).sort() : [])
  return { validFrom: all("validFrom")[0], validUntil: all("validUntil").at(-1) }
}

const OTHERS_WORDS = "a trait or a preference can't rest on someone else's words unless they name the person: put it on whoever said it"
const LIMIT_STAYS = "a limit stays in the words it was set in until whoever set it lifts it"

/** The sentence of a quote (or several in a row) that is exactly `text`, ignoring case, quotation marks, curly
 * or straight apostrophes and end punctuation, as it was said; null when `text` is only part of a sentence, or a quote cut short. */
function wholeSentence(text: string, evidence: readonly Evidence[]): string | null {
  const bare = (sentence: string) => sentence.replace(/^[\s"“”]+|[\s"“”.!?;]+$/g, "")
  const sentences = (words: string) => words.split(/(?<=[.!?;])\s+|\n+/)
  const plain = (words: string) => words.normalize("NFC").replace(/[‘’]/g, "'").toLowerCase()
  const wanted = plain(bare(sentences(text).join(" ")))
  for (const quote of evidence.map((e) => e.quote).filter((q): q is string => q !== undefined)) {
    if (quote.length >= QUOTE_LIMIT) continue
    const said = sentences(quote)
    for (const i of said.keys()) {
      const run = bare(said.slice(i, i + sentences(text).length).join(" "))
      if (plain(run) === wanted) return run
    }
  }
  return null
}
