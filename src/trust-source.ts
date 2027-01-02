// Who set a record's trust level, when and how.
//
// A level somebody chose and one that came by default look the same in `trustLevel`, so
// every writer of a level also writes a `trustSource`. A record without one (written
// before this existed, or by something else) does not know, and nothing guesses for it.
import type { FriendRecord, TrustLevel, TrustSource, TrustSourceHow } from "./types"
import { capStructuredRecordString } from "./util/cap-string"

/** How a level was set, for a caller that sets one. Leave it out for a direct choice. */
export interface TrustSourceInput {
  how: TrustSourceHow
  by?: string
  words?: string
  from?: string
}

const CHOSEN: ReadonlySet<TrustSourceHow> = new Set(["owner", "direct"])

export function isChosen(source: TrustSource | undefined): boolean {
  return source !== undefined && CHOSEN.has(source.how)
}

export function isDefaultHow(how: TrustSourceHow): boolean {
  return !CHOSEN.has(how)
}

/** The record's source, or undefined when it has none or the level has since been
 * changed by a writer that did not update it. */
export function trustSourceOf(friend: FriendRecord): TrustSource | undefined {
  return friend.trustSource?.level === (friend.trustLevel ?? "stranger") ? friend.trustSource : undefined
}

/** Whether a default (a shared group, somebody's word, linking an agent) may give this
 * record a level: only when it has none, nobody chose that, and no reset is waiting for
 * the owner. */
export function canTakeDefaultTrust(friend: FriendRecord): boolean {
  return (friend.trustLevel ?? "stranger") === "stranger" && friend.trustReset === undefined && !isChosen(trustSourceOf(friend))
}

/** Whether the level came only from a shared group or somebody's word for them. */
export function isHearsay(friend: FriendRecord): boolean {
  const how = trustSourceOf(friend)?.how
  return how === "shared_group" || how === "vouched"
}

/** The source to store when `level` is set. Setting a chosen level to what it already is,
 * with nothing new to say about it, keeps who chose it and their words. */
export function nextTrustSource(
  current: FriendRecord | null | undefined,
  level: TrustLevel,
  at: string,
  input: TrustSourceInput = { how: "direct" },
): TrustSource {
  const held = current ? trustSourceOf(current) : undefined
  const words = input.words?.trim()
  if (held && isChosen(held) && held.level === level && !words && (input.how === "direct" || held.how === input.how)) return held
  return {
    level,
    how: input.how,
    at,
    ...(input.by ? { by: input.by } : {}),
    ...(words ? { words: capStructuredRecordString(words) } : {}),
    ...(input.from ? { from: input.from } : {}),
  }
}

const TRUST_LEVELS: readonly unknown[] = ["family", "friend", "acquaintance", "stranger"] satisfies TrustLevel[]
const HOWS: readonly unknown[] = ["owner", "direct", "shared_group", "vouched", "first_contact", "machine_owner", "account_roster", "own_agent"] satisfies TrustSourceHow[]

/** A stored source, or undefined when it is not a whole one. */
export function normalizeTrustSource(raw: unknown): TrustSource | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Partial<TrustSource>
  if (!TRUST_LEVELS.includes(r.level) || !HOWS.includes(r.how) || typeof r.at !== "string") return undefined
  return {
    level: r.level!,
    how: r.how!,
    at: r.at,
    ...(typeof r.by === "string" ? { by: r.by } : {}),
    ...(typeof r.words === "string" ? { words: r.words } : {}),
    ...(typeof r.from === "string" ? { from: r.from } : {}),
  }
}
