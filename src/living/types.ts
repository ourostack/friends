// The living side of friends: what happens in rooms (observations), what the agent comes to think of people and rooms
// (impressions), and the rhythm it reflects on them. None of it is trust: learning never writes a trust field.

import type { IdentityProvider } from "../types"

/** Who did something: a friend id, a `provider:externalId` handle for someone not yet known, or the agent itself. */
export type PartyRef = string

/** The agent, wherever a party is named. */
export const AGENT: PartyRef = "agent"

/** Someone the harness says is in a room, as it knows them: who that is in the friend store is looked up when read. */
export interface RosterMember {
  provider: IdentityProvider
  externalId: string
  displayName?: string
  kind?: "human" | "agent"
}

export type RoomKind = "group" | "direct"

export type ObservationType = "message" | "reaction" | "rest" | "followed_up" | "ruled_out" | "overtaken"

/** Feedback a message carries, found by a small word list (no model). */
export type FeedbackSignal = "thanks" | "calm_down" | "style_request" | "correction"

export interface Observation {
  id: string
  /** When it happened. */
  at: string
  /** Its place in the order friends was told, when that isn't the order things happened in: one told late counts from here
   * for what the agent, or a reflection, had read. */
  told?: string
  type: ObservationType
  from: PartyRef
  /** Who it was addressed to, when the harness knows. */
  to?: PartyRef[]
  /** The observation (or the harness's own message id) this one answers or reacts to. */
  replyTo?: string
  /** For the agent's own message or rest, when the harness says: what it had read by then, by observation id or `messageId`. */
  read?: string[]
  /** The harness's own id for this message, so later replies and reactions can name it. */
  messageId?: string
  /** A short quote, kept so an impression can say why. At most 280 characters. */
  text?: string
  reaction?: string
  signals?: FeedbackSignal[]
  /** For `followed_up`, `ruled_out` and `overtaken`: the follow-up impression it closes. */
  impressionId?: string
  /** For `ruled_out`: the limit that doesn't allow the follow-up. */
  limitId?: string
  /** Which copy of the agent heard it, when a store that several share says so. */
  by?: string
  /** Heard by a copy that already knew everything about them was forgotten at this time, so that doesn't cover it. */
  since?: string
}

export interface RoomLog {
  id: string
  name?: string
  kind: RoomKind
  /** The latest complete membership supplied by the harness, including an empty roster. */
  roster?: { members: RosterMember[]; updatedAt: string }
  /** The room's own time zone, when someone stated it; otherwise its members' zones speak for it. */
  timeZone?: string
  /** The observations friends was told of last, at most ROOM_LOG_LIMIT, in the order they happened. */
  observations: Observation[]
  /** Every observation told up to here has been read by a reflection, apart from those `read` speaks for. */
  lastReflectedAt?: string
  /** For what each copy of the agent heard (`by`), how far a reflection has read. */
  read?: Record<string, string>
  /** How far a brief handed to the agent reads, until it answers with proposals; `briefed` is that for each copy. */
  briefedUntil?: string
  briefed?: Record<string, string>
  createdAt: string
}

/** matters: what someone cares about; works_on: what they are working on now; whereabouts: where someone is and for how long; relation: how they relate to another person (`with`); limit: a
 * limit someone set, kept in their own words and span. */
export type ImpressionKind = "trait" | "preference" | "norm" | "matters" | "works_on" | "follow_up" | "whereabouts" | "relation" | "limit"

/** Where a whereabouts came from: someone said it, or a location share. */
export type WhereaboutsSource = "said" | "shared_location"

export type ImpressionBasis = "stated" | "inferred"

export type StrengthBand = "strong" | "likely" | "faint" | "faded"

export type Subject = { person: string } | { room: string }

export interface Evidence {
  room: string
  observationId: string
  at: string
  quote?: string
}

export interface Impression {
  id: string
  about: Subject
  kind: ImpressionKind
  text: string
  /** What it is about, in plain words (email, food), so everything on it can be asked for together. */
  topic?: string
  basis: ImpressionBasis
  /** Strength at `lastConfirmedAt`; read it through `strengthAt`. */
  strength: number
  confirmations: number
  contradictions?: number
  formedAt: string
  lastConfirmedAt: string
  lastContradictedAt?: string
  /** When it was last said, which can be well before a reflection confirmed it, and which nothing said against it moves. */
  saidAt?: string
  /** When a follow-up is due, or, with `everyDays`, a day it happens. A whole day is its midnight in UTC. */
  dueAt?: string
  /** It comes round again every so many days from `dueAt`: a promised reminder, a class every other Thursday. */
  everyDays?: number
  /** The date before `dueAt` of a follow-up that comes round again, kept once that date's was done. */
  lastDueAt?: string
  /** When a follow-up was closed: it was done, or `ruledOutBy` or `overtakenBy` says why it wasn't. */
  doneAt?: string
  /** The limit (an impression id) a follow-up would have broken, so it was closed without being done. Kept while that
   * limit holds, so reflection doesn't write it again. */
  ruledOutBy?: string
  /** For a follow-up closed because what it was about was settled some other way: the observation that says so. */
  overtakenBy?: string
  /** Who told the agent: a friend id, or the person themselves for something a sense passed on. On a follow-up, the
   * agent itself, when it said it would. */
  saidBy?: PartyRef
  /** A limit: false when it is only how to treat the person ("don't text her"). True, or not known yet, it keeps
   * something from them ("don't tell her"). */
  secret?: boolean
  /** The span it holds for: a trip, a limit for a while, or, for a norm and the like, until someone said that what it
   * rested on is over. Outside it, it has no strength. */
  validFrom?: string
  validUntil?: string
  /** A limit's ending event, in the setter's words. It holds until evidence shows this happened, or its date ends. */
  endsWhen?: string
  /** Named days before normalization, so room-limit text does not mistake a midnight timestamp for a whole day. */
  validFromDay?: string
  validUntilDay?: string
  /** When someone said that what it rested on is over. */
  over?: string
  /** A whereabouts' source; absent means said. */
  source?: WhereaboutsSource
  /** A shared location's coordinates, rounded to about a kilometre. */
  place?: { lat: number; lon: number }
  /** A relation's other person (a friend id). */
  with?: string
  /** The versions of it this one replaced, so another copy's older one can't come back. */
  past?: string[]
  /** What a dream merged into this one, so that its words go when any of that is forgotten. */
  from?: string[]
  /** Formed by a copy that already knew everything about them was forgotten at this time, so that doesn't cover it. */
  since?: string
  /** The impression this was a version of, when two copies changed one differently and both stayed. */
  of?: string
  evidence: Evidence[]
}

export type RhythmSource = "activity" | "agent" | "sense" | "person"

/** A person's time zone, kept in `_rhythms/<friendId>.json` so any harness can read it, and the counts it is guessed from. */
export interface PersonRhythm {
  schemaVersion: 1
  friendId: string
  /** IANA zone; a fixed offset such as `Etc/GMT+8` when guessed from activity alone. */
  timeZone?: string
  /** stated: a sense reported it or the person said it. An inference never overwrites a stated value. */
  timeZoneBasis?: "stated" | "inferred"
  /** Who set it. friends re-reads a zone from activity only while it is unstated and came from activity (or nobody):
   * the agent's own judgement (such as travel) holds until the person or a sense says otherwise. */
  timeZoneSource?: RhythmSource
  lastSeenAt?: string
  updatedAt: string
  /** Running message counts by UTC hour, the evidence a zone is guessed from. */
  utcHourCounts: number[]
  messages: number
  activeDays: number
  /** The last UTC day number they wrote on. */
  lastDay?: number
}

export interface LivingState {
  /** How often the agent dreams, in hours; 0 means off. */
  dreamEveryHours: number
  lastDreamAt?: string
}

export const DEFAULT_DREAM_EVERY_HOURS = 24
export const ROOM_LOG_LIMIT = 500
export const QUOTE_LIMIT = 280
export const EVIDENCE_LIMIT = 8
