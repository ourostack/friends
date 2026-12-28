// Git keeps both copies' complete lines. Resolve them before exposing a FriendRecord, including on the first
// read after a merge. Only the store sees _sync; an ordinary put must carry forward the version it read from disk.
import { isDeepStrictEqual } from "node:util"
import { shortHash } from "./living/join"
import { AlreadyCounted, UnresolvedIdentityError } from "./store"
import { importedOutcomeKey, MAX_IMPORTED_OUTCOMES_PER_PEER } from "./share"
import type { PutOptions } from "./store"
import type { AgentMeta, ExternalId, FriendRecord, ImportedNote, ImportedOutcome } from "./types"
import { TRUST_RANK } from "./trust-mutation"

type Clock = Record<string, number>
interface Counts {
  writes: number
  tokens: number
  familiarity: number
}
interface Sync {
  v: 1
  copies: Record<string, Counts>
  versions: Record<string, Clock>
  uses: Record<string, number>
  unlinked?: string[]
}
export type StoredFriend = FriendRecord & { _sync?: Sync }
type Snapshot = FriendRecord & { _sync: Sync }

export const identityKey = (id: ExternalId) => JSON.stringify([id.provider, id.externalId, id.tenantId ?? null])
const field = (section: string, key: string) => shortHash(JSON.stringify([section, key]), 32)
const linkKey = (id: ExternalId) => field("externalIds", identityKey(id))
const rank = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const byValue = (a: unknown, b: unknown) => rank(JSON.stringify(a), JSON.stringify(b))
const index = <T>(items: T[], key: (item: T) => string): Record<string, T> => Object.fromEntries(items.map((item) => [key(item), item]))

/** A known retirement cannot be undone by a copy that hasn't followed the key change yet. */
export function combineRetirements(records: FriendRecord[]): Pick<FriendRecord, "retiredDids"> | Error {
  const next = new Map<string, string>()
  for (const { retiredDids } of records) {
    if (retiredDids === undefined) continue
    if (!object(retiredDids)) return new Error("invalid retired DID history")
    for (const [old, successor] of Object.entries(retiredDids)) {
      if (!old || old.trim() !== old || typeof successor !== "string" || !successor || successor.trim() !== successor) {
        return new Error("invalid retired DID entry")
      }
      if (next.has(old) && next.get(old) !== successor) return new Error("conflicting successors for a retired DID; verify the peer's key history")
      next.set(old, successor)
    }
  }
  const checked = new Set<string>()
  for (const old of next.keys()) {
    const path = new Set<string>()
    let did: string | undefined = old
    while (did !== undefined && !checked.has(did)) {
      if (path.has(did)) return new Error("cycle in retired DID history; verify the peer's key history")
      path.add(did)
      did = next.get(did)
    }
    for (const seen of path) checked.add(seen)
  }
  return next.size ? { retiredDids: Object.fromEntries([...next].sort(([a], [b]) => rank(a, b))) } : {}
}

export function retirementHistory(...records: FriendRecord[]): Pick<FriendRecord, "retiredDids"> {
  const history = combineRetirements(records)
  if (history instanceof Error) throw history
  return history
}

function access(r: FriendRecord) {
  return {
    trustLevel: r.trustLevel!, role: r.role, admissionState: r.admissionState!, initiativePolicy: r.initiativePolicy!,
    capabilityProfileId: r.capabilityProfileId, delegationGrant: r.delegationGrant, trustReset: r.trustReset,
  }
}

const admissions = ["revoked", "unverified", "active"]
const initiatives = ["none", "reactive_only", "request_follow_up_only", "proactive"]

function restrict(choices: ReturnType<typeof access>[]) {
  const lower = choices.sort((a, b) => TRUST_RANK[a.trustLevel] - TRUST_RANK[b.trustLevel] || byValue(a, b))[0]
  return {
    ...lower,
    admissionState: choices.map((c) => c.admissionState).sort((a, b) => admissions.indexOf(a) - admissions.indexOf(b))[0],
    initiativePolicy: choices.map((c) => c.initiativePolicy).sort((a, b) => initiatives.indexOf(a) - initiatives.indexOf(b))[0],
    capabilityProfileId: choices.every((c) => c.capabilityProfileId === lower.capabilityProfileId) ? lower.capabilityProfileId : undefined,
    delegationGrant: lower.trustLevel === "family" && choices.every((c) => isDeepStrictEqual(c.delegationGrant, lower.delegationGrant)) ? lower.delegationGrant : undefined,
    trustReset: choices.find((c) => c.trustReset)?.trustReset,
  }
}

/** The history budget must never trap a grant. Check the actual before/after records, not just the caller's flag. */
export function onlyReducesAccess(before: FriendRecord, after: FriendRecord): boolean {
  const a = access(before)
  const b = access(after)
  const reduced = TRUST_RANK[b.trustLevel] < TRUST_RANK[a.trustLevel]
  if (TRUST_RANK[b.trustLevel] > TRUST_RANK[a.trustLevel]
    || (b.role !== a.role && !(reduced && b.role === b.trustLevel))
    || admissions.indexOf(b.admissionState) > admissions.indexOf(a.admissionState)
    || initiatives.indexOf(b.initiativePolicy) > initiatives.indexOf(a.initiativePolicy)
    || (b.capabilityProfileId !== undefined && b.capabilityProfileId !== a.capabilityProfileId)
    || (b.delegationGrant !== undefined && !isDeepStrictEqual(b.delegationGrant, a.delegationGrant))
    || !isDeepStrictEqual(a.trustReset, b.trustReset)) return false
  const remaining = before.externalIds.filter((old) => after.externalIds.some((id) => isDeepStrictEqual(id, old)))
  if (remaining.length === before.externalIds.length && isDeepStrictEqual(a, b)) return false
  const expected = { ...before, ...b, externalIds: remaining, updatedAt: after.updatedAt, recordGeneration: after.recordGeneration }
  return isDeepStrictEqual(expected, { ...after, ...b })
}

function binding(meta?: AgentMeta) {
  return { identity: meta?.identity, did: meta?.a2a?.did, agentId: meta?.a2a?.agentId }
}

function agreedBinding(choices: ReturnType<typeof binding>[]) {
  const first = choices[0]
  const withoutTime = (choice: ReturnType<typeof binding>) => ({
    ...choice, identity: choice.identity && { ...choice.identity, pinnedAt: undefined },
  })
  if (!choices.every((choice) => isDeepStrictEqual(withoutTime(choice), withoutTime(first)))) {
    throw new Error("conflicting peer identity changes; verify the peer and key independently before repairing the record")
  }
  const time = choices.map((c) => c.identity?.pinnedAt).sort()[0]
  return first.identity && time ? { ...first, identity: { ...first.identity, pinnedAt: time } } : first
}

function entries(r: FriendRecord) {
  const { outcomes = [], sharedMissions = [], bundleName, mailbox, a2a } = r.agentMeta ?? {}
  const { did: _did, agentId: _agentId, ...route } = a2a ?? {}
  const importedNotes = Object.entries(r.importedNotes ?? {}).flatMap(([by, notes]) =>
    Object.entries(notes).map(([key, note]) => ({ by, key, note })))
  const importedOutcomes = Object.entries(r.importedOutcomes ?? {}).flatMap(([by, list]) =>
    list.map((outcome) => ({ by, outcome })))
  return {
    access: { "": access(r) },
    name: { "": r.name },
    peer: { "": { kind: r.kind, bundleName } },
    binding: { "": binding(r.agentMeta) },
    route: { "": route },
    mailbox: { "": mailbox },
    preferences: r.relationshipPolicy!.preferences,
    notes: r.notes,
    externalIds: index(r.externalIds, identityKey),
    toolPreferences: r.toolPreferences,
    connections: index(r.connections!, (c) => JSON.stringify(c)),
    tenants: index(r.tenantMemberships, (t) => t),
    missions: index(sharedMissions, (m) => m),
    outcomes: index(outcomes, (o) => JSON.stringify(o)),
    importedNotes: index(importedNotes, ({ by, key }) => JSON.stringify([by, key])),
    importedOutcomes: index(importedOutcomes, ({ by, outcome }) => importedOutcomeKey(by, outcome)),
    importedExternalIds: index(r.importedExternalIds ?? [], (id) => JSON.stringify(id)),
  }
}

function values(r: FriendRecord, writing?: { record: FriendRecord; fields: Map<string, unknown> }) {
  const fields = new Map<string, unknown>()
  const { importedOutcomes, ...rest } = entries(r)
  for (const [section, table] of Object.entries(rest)) {
    for (const [key, value] of Object.entries(table)) fields.set(field(section, key), value)
  }
  // A full peer slot evicts old imports to make room. Keep their clocks unchanged: an unchanged
  // copy cannot restore them, but a fresh reimport on another copy supersedes the old version.
  for (const [key, item] of Object.entries(importedOutcomes)) {
    const id = field("importedOutcomes", key)
    if (writing?.record.importedOutcomes?.[item.by]?.length === MAX_IMPORTED_OUTCOMES_PER_PEER && !writing.fields.has(id)) continue
    fields.set(id, item)
  }
  return fields
}

export function changedFriend(previous: StoredFriend | null, next: FriendRecord, copy: string, options: PutOptions): Snapshot {
  const { usageId, unlinked } = options
  const base = previous ?? next
  const counts = { writes: base.recordGeneration!, tokens: base.totalTokens, familiarity: base.agentMeta?.familiarity ?? 0 }
  const sync: Sync = previous?._sync ?? { v: 1, copies: { base: counts }, uses: {}, versions: {} }
  if (previous) {
    const own = sync.copies[copy] ?? { writes: 0, tokens: 0, familiarity: 0 }
    const delta = next.totalTokens - previous.totalTokens
    if (usageId !== undefined) {
      const use = shortHash(usageId, 32)
      if (Object.hasOwn(sync.uses, use)) throw new AlreadyCounted()
      sync.uses[use] = delta
    } else {
      own.tokens += delta
    }
    own.familiarity += (next.agentMeta?.familiarity ?? 0) - counts.familiarity
    own.writes++
    sync.copies[copy] = own
    const after = values(next)
    const before = values(previous, { record: next, fields: after })
    // A changed clock with no corresponding value is a tombstone. It contains neither the old note nor the handle.
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if (!isDeepStrictEqual(before.get(key), after.get(key))) (sync.versions[key] ??= {})[copy] = own.writes
    }
    // An elevation on the other copy didn't authorize a handle or a peer identity this copy just added.
    if (options.accessDecision || !isDeepStrictEqual(previous.externalIds, next.externalIds)
      || !isDeepStrictEqual(binding(previous.agentMeta), binding(next.agentMeta))) {
      (sync.versions[field("access", "")] ??= {})[copy] = own.writes
    }
    if (unlinked) {
      // A pending claim can supply an id that wasn't yet in the on-disk record.
      const key = linkKey(unlinked)
      sync.unlinked = [...(sync.unlinked ?? []), key]
      const clock = sync.versions[key] ??= {}
      clock[copy] = own.writes
    }
  }
  if (sync.unlinked) {
    const relink = options.relinked && linkKey(options.relinked)
    for (const id of next.externalIds) {
      const key = linkKey(id)
      if (!sync.unlinked.includes(key)) continue
      if (key !== relink) throw new UnresolvedIdentityError("this identity was unlinked; explicitly link it to the intended friend")
      sync.unlinked = sync.unlinked.filter((removed) => removed !== key)
    }
  }
  return { ...next, _sync: sync }
}

export function wasUnlinked(record: StoredFriend, id: ExternalId): boolean {
  return record._sync?.unlinked?.includes(linkKey(id)) ?? false
}

/** A later edit has seen every change to this field that the earlier one saw, plus at least one more. */
function later(a: Clock, b: Clock) {
  return Object.keys(b).every((k) => a[k] >= b[k]) && Object.keys(a).some((k) => a[k] > (b[k] ?? 0))
}

type Note = FriendRecord["notes"][string]

/** Saving the same fact again does not make a second fact or confer permission to share it. */
function distinctNotes(notes: Note[]): Note[] {
  const kept: Note[] = []
  for (const note of notes) {
    const previous = kept.find((item) => item.value === note.value && isDeepStrictEqual(item.provenance, note.provenance))
    if (!previous) kept.push({ ...note })
    else {
      if (note.savedAt > previous.savedAt) previous.savedAt = note.savedAt
      if (!note.shareable) delete previous.shareable
    }
  }
  return kept
}

function join(rows: Snapshot[]): Snapshot {
  const sync: Sync = { v: 1, copies: {}, uses: {}, versions: {} }
  const tables = rows.map((row) => ({ table: entries(row), versions: row._sync.versions }))
  for (const { _sync: state } of rows) {
    for (const [copy, counts] of Object.entries(state.copies)) {
      const prior = sync.copies[copy]
      if (prior?.writes === counts.writes && !isDeepStrictEqual(prior, counts)) throw new Error("conflicting counts at one friend record clock")
      if (counts.writes > (sync.copies[copy]?.writes ?? -1)) sync.copies[copy] = counts
    }
    for (const [use, tokens] of Object.entries(state.uses)) sync.uses[use] = Math.max(tokens, sync.uses[use] ?? 0)
    for (const [key, clock] of Object.entries(state.versions)) {
      const combined = sync.versions[key] ??= {}
      for (const [copy, n] of Object.entries(clock)) combined[copy] = Math.max(combined[copy] ?? 0, n)
    }
  }

  function table<T>(section: keyof ReturnType<typeof entries>, select: (row: ReturnType<typeof entries>) => Record<string, T>, resolve?: (choices: T[]) => T[], eligible = tables) {
    const maps = eligible.map((row) => select(row.table))
    const keys = new Set(maps.flatMap(Object.keys))
    const result = new Map<string, T>()
    for (const key of [...keys].sort()) {
      const id = field(section, key)
      const clocks = eligible.map((row) => row.versions[id] ?? {})
      const current = maps.filter((_, i) => !clocks.some((clock) => later(clock, clocks[i])))
      if (current.some((map) => !Object.hasOwn(map, key))) continue
      const choices = current.map((map) => map[key]).sort(byValue)
      const [first, ...others] = resolve ? resolve(choices) : [choices[0]]
      result.set(key, first)
      for (const other of others) {
        let alias = `${key} (${shortHash(JSON.stringify(other))})`
        while (keys.has(alias) || result.has(alias)) alias += "+"
        result.set(alias, other)
        sync.versions[field(section, alias)] = { ...sync.versions[id] }
      }
    }
    return Object.fromEntries(result)
  }

  const externalIds = Object.values(table("externalIds", (t) => t.externalIds))
  const unlinked = new Set(rows.flatMap((row) => row._sync.unlinked ?? []))
  for (const id of externalIds) unlinked.delete(linkKey(id))
  if (unlinked.size) sync.unlinked = [...unlinked].sort()
  const counts = Object.values(sync.copies)
  const { kind, bundleName } = table("peer", (t) => t.peer)[""]
  const { identity, did, agentId } = table("binding", (t) => t.binding, (choices) => [agreedBinding(choices)])[""]
  // The old peer's mailbox and endpoints cannot follow a DID change.
  const samePeer = tables.filter(({ table }) => {
    const source = table.binding[""]
    return (source.identity?.did ?? source.did) === (identity?.did ?? did)
  })
  const route = table("route", (t) => t.route, undefined, samePeer)[""]
  const mailbox = table("mailbox", (t) => t.mailbox, undefined, samePeer)[""]
  const preferences = table("preferences", (t) => t.preferences, (choices) => [choices.sort((a, b) => b.version - a.version)[0]])
  const importedNotes: Record<string, Record<string, ImportedNote>> = Object.create(null)
  const importedOutcomes: Record<string, ImportedOutcome[]> = Object.create(null)
  for (const { by, key, note } of Object.values(table("importedNotes", (t) => t.importedNotes))) (importedNotes[by] ??= Object.create(null))[key] = note
  const outcomes = table("importedOutcomes", (t) => t.importedOutcomes, (choices) =>
    [choices.sort((a, b) => rank(b.outcome.importedAt, a.outcome.importedAt))[0]])
  for (const { by, outcome } of Object.values(outcomes)) (importedOutcomes[by] ??= []).push(outcome)
  for (const [by, slot] of Object.entries(importedOutcomes)) {
    importedOutcomes[by] = slot.sort((a, b) => rank(a.importedAt, b.importedAt)).slice(-MAX_IMPORTED_OUTCOMES_PER_PEER)
  }
  const importedExternalIds = Object.values(table("importedExternalIds", (t) => t.importedExternalIds))
  return {
    ...rows[0], _sync: sync,
    ...retirementHistory(...rows),
    ...table("access", (t) => t.access, (choices) => [restrict(choices)])[""],
    relationshipPolicy: { schemaVersion: 1, version: Math.max(...rows.map((row) => row.relationshipPolicy!.version)), preferences },
    name: table("name", (t) => t.name)[""], kind, externalIds,
    notes: table("notes", (t) => t.notes, distinctNotes), toolPreferences: table("toolPreferences", (t) => t.toolPreferences),
    tenantMemberships: Object.values(table("tenants", (t) => t.tenants)), connections: Object.values(table("connections", (t) => t.connections)),
    importedNotes: Object.keys(importedNotes).length ? importedNotes : undefined,
    importedOutcomes: Object.keys(importedOutcomes).length ? importedOutcomes : undefined,
    importedExternalIds: importedExternalIds.length ? importedExternalIds : undefined,
    agentMeta: bundleName === undefined ? undefined : {
      bundleName, identity, mailbox, a2a: { ...route, did, agentId },
      sharedMissions: Object.values(table("missions", (t) => t.missions)),
      outcomes: Object.values(table("outcomes", (t) => t.outcomes)).sort((a, b) => rank(a.timestamp, b.timestamp)),
      familiarity: counts.reduce((n, c) => n + c.familiarity, 0),
    },
    recordGeneration: counts.reduce((n, c) => n + c.writes, 0),
    totalTokens: counts.reduce((n, c) => n + c.tokens, 0) + Object.values(sync.uses).reduce((n, amount) => n + amount, 0),
  }
}

const digest = /^[0-9a-f]{32}$/
const object = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value)

/** JSON.parse accepts duplicate keys, keeping the last one. A Git union of legacy, indented objects can look
 * like valid JSON that way, even with two different trust levels. Run only on syntactically valid JSON. */
function rejectDuplicateKeys(text: string) {
  const stack: Set<string>[] = []
  for (const [token, string, colon] of text.matchAll(/[{}]|("(?:[^"\\]|\\.)*")\s*(:?)/g)) {
    if (token === "{") stack.push(new Set())
    else if (token === "}") stack.pop()
    else if (colon) {
      const keys = stack[stack.length - 1]
      const key: string = JSON.parse(string)
      if (keys.has(key)) throw new Error("duplicate key in friend record; resolve the legacy merge before writing")
      keys.add(key)
    }
  }
}

/** Git can put several conflict hunks inside one indented legacy object. Rebuild each side with its common
 * lines, including the base for diff3. These are possible identities only, never a choice of winner. */
function conflictSides(lines: string[]): string[][] | null {
  const ours: string[] = [], theirs: string[] = [], base: string[] = []
  const sides = lines.some((line) => /^\|{7}(?: .*)?$/.test(line)) ? [ours, theirs, base] : [ours, theirs]
  let side: string[] | undefined
  let start = 0
  for (const line of lines) {
    if (!/^(?:<<<<<<<|\|{7}|=======|>>>>>>>)/.test(line)) {
      if (side) side.push(line)
      else for (const view of sides) view.push(line)
      continue
    }
    // Removing a member can leave an empty hunk inside a complete object, never an empty snapshot.
    if (side && side.length === start && side[0] !== "{") return null
    if (!side && /^<<<<<<<(?: .*)?$/.test(line)) side = ours
    else if (side === ours && /^\|{7}(?: .*)?$/.test(line)) side = base
    else if (side === (sides.length === 3 ? base : ours) && line === "=======") side = theirs
    else if (side === theirs && /^>>>>>>>(?: .*)?$/.test(line)) side = undefined
    else return null
    start = side?.length ?? 0
  }
  return side ? null : sides
}

export function potentialMatches(text: string): FriendRecord[] | null {
  const lines = text.trim().split(/\r?\n/)
  const conflict = /^<<<<<<<(?: |$)/m.test(text)
  const views = conflict ? conflictSides(lines) : [lines]
  if (!views) return null
  const candidates: FriendRecord[] = []
  try {
    for (const view of views) {
      const records = view.every((line) => line.startsWith("{") && line.endsWith("}")) ? view : [view.join("\n")]
      for (const source of records) {
        const raw: StoredFriend = JSON.parse(source)
        rejectDuplicateKeys(source)
        retirementHistory(raw)
        const legacy = conflict && records.length === 1 && !Object.hasOwn(raw, "_sync")
        if ((!legacy && (raw._sync?.v !== 1 || typeof raw.recordIncarnation !== "string"))
          || typeof raw.id !== "string" || typeof raw.name !== "string" || !Array.isArray(raw.externalIds)
          || (raw.agentMeta !== undefined && (raw.kind !== "agent" || typeof raw.agentMeta.bundleName !== "string"))
          || !raw.externalIds.every((id) => typeof id.provider === "string" && typeof id.externalId === "string"
            && (id.tenantId === undefined || typeof id.tenantId === "string"))) return null
        const { _sync, ...record } = raw
        candidates.push(record)
      }
    }
  } catch {
    return null
  }
  return candidates
}

function snapshot(raw: StoredFriend, id: string, normalize: (raw: FriendRecord) => FriendRecord): Snapshot {
  const state = raw._sync
  if (state?.v !== 1 || typeof raw.recordIncarnation !== "string" || !raw.recordIncarnation
    || raw.id.toLowerCase() !== id.toLowerCase() || typeof raw.trustLevel !== "string" || !Object.hasOwn(TRUST_RANK, raw.trustLevel)
    || !object(state.copies) || !Object.hasOwn(state.copies, "base") || !object(state.versions) || !object(state.uses)) {
    throw new Error("invalid or unsupported friend record snapshot")
  }
  for (const [copy, c] of Object.entries(state.copies)) {
    if (!/^(?:[a-f0-9]+|base)$/.test(copy) || !Number.isSafeInteger(c.writes) || c.writes < 0 || !Number.isFinite(c.tokens) || !Number.isFinite(c.familiarity)) {
      throw new Error("invalid friend record counters")
    }
  }
  if (raw.recordGeneration !== Object.values(state.copies).reduce((n, c) => n + c.writes, 0)) throw new Error("inconsistent friend record generation")
  for (const [key, clock] of Object.entries(state.versions)) {
    if (!digest.test(key) || !object(clock) || !Object.entries(clock).every(([copy, n]) => Number.isSafeInteger(n) && n > 0 && n <= state.copies[copy]?.writes)) {
      throw new Error("invalid friend record field clock")
    }
  }
  if (!Object.entries(state.uses).every(([key, amount]) => digest.test(key) && Number.isFinite(amount))
    || (state.unlinked !== undefined && (!Array.isArray(state.unlinked) || !state.unlinked.every((key) => digest.test(key))))) {
    throw new Error("invalid friend record usage or unlink history")
  }
  return { ...normalize(raw), _sync: state }
}

export function readFriend(text: string, id: string, normalize: (raw: FriendRecord) => FriendRecord): StoredFriend | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    if (/^<<<<<<<(?: |$)/m.test(text)) throw new Error("unresolved Git conflict in friend record")
    if (!text.includes('"_sync"')) return null
    const unique = new Map<string, Snapshot>()
    for (const line of text.trim().split(/\r?\n/)) {
      const row = snapshot(JSON.parse(line), id, normalize)
      rejectDuplicateKeys(line)
      const clock = JSON.stringify(Object.entries(row._sync.copies).map(([key, c]) => [key, c.writes]).sort(byValue))
      const same = unique.get(clock)
      if (same && !isDeepStrictEqual(same, row)) throw new Error("conflicting friend records at the same clock")
      unique.set(clock, row)
    }
    const rows = [...unique.values()]
    if (rows.some((row) => row.id !== rows[0].id || row.recordIncarnation !== rows[0].recordIncarnation)) throw new Error("cannot combine different friend record incarnations")
    return join(rows.sort((a, b) => rank(b.updatedAt, a.updatedAt) || byValue(a, b)))
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  rejectDuplicateKeys(text)
  const raw = parsed as StoredFriend
  return Object.hasOwn(raw, "_sync") ? snapshot(raw, id, normalize) : normalize(raw)
}
