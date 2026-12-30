// Two copies of one agent that share a bundle through git (#994). They are merged with the command Ouro's bundle sync
// uses, and everyone here is made up.
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  FileLivingStore, FriendResolver, accumulateFriendTokens, applyFriendNote, correctImpression, forget, linkExternalId, perceive,
  recordRelationshipOutcome, reflect, restate, setFriendAccess, setFriendTrust, unlinkExternalId,
} from "../index"
import type { FriendRecord, Impression, ObserveEvent } from "../index"
import { askImpressions, newImpression } from "../living/impressions"
import { observe } from "./_told"
import { changedImpressions, joinImpressions, joinRhythm, joinRoom, joinState, joinWiped, parseLines, renderLines, shortHash } from "../living/join"
import type { ImpressionLine, RhythmLine, RoomLine } from "../living/join"
import type { Observation, PersonRhythm } from "../living/types"
import { dispatchTool } from "../mcp/dispatch"
import { FileFriendStore } from "../store-file"
import { importProfileShare, MAX_IMPORTED_OUTCOMES_PER_PEER } from "../share"

// Every sync here is some twenty git commands.
vi.setConfig({ testTimeout: 60_000 })

const T0 = new Date("2026-12-20T16:00:00.000Z")
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000).toISOString()
const ROOM = "group:hikes"
const PAT = { person: "pat" }
const DAY_MINUTES = 1440

const person = { id: "pat", name: "Pat", role: "friend", trustLevel: "friend", externalIds: [], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: at(0), updatedAt: at(0), schemaVersion: 1 } as never

let root: string
const git = (copy: string, args: string[], input?: string) => execFileSync("git", ["-C", copy, "-c", "user.name=copy", "-c", "user.email=copy@example.com", ...args], { encoding: "utf8", input })

class Copy {
  readonly dir: string
  readonly friendsDir: string
  living!: FileLivingStore
  friends!: FileFriendStore
  constructor(name: string, from?: Copy) {
    this.dir = join(root, name)
    if (from) execFileSync("git", ["clone", "-q", from.dir, this.dir])
    else execFileSync("git", ["init", "-q", "-b", "main", this.dir])
    this.friendsDir = join(this.dir, "friends")
    mkdirSync(this.friendsDir, { recursive: true })
  }
  /** Starts friends on this copy, as a harness does. */
  open(): this {
    this.living = new FileLivingStore(this.friendsDir)
    this.openShared()
    return this
  }
  openShared() {
    // The synthetic host has upgraded every reader. This rule is local to this one clone.
    mkdirSync(join(this.dir, ".git", "info"), { recursive: true })
    writeFileSync(join(this.dir, ".git", "info", "attributes"), "friends/[A-Za-z0-9]*.json text eol=lf merge=union\n")
    this.friends = new FileFriendStore(this.friendsDir, { sharedRecords: 1, maxSyncBytes: 16_384 })
  }
  commit(): string {
    git(this.dir, ["add", "-A"])
    git(this.dir, ["commit", "-q", "--allow-empty", "-m", "sync: update"])
    return git(this.dir, ["rev-parse", "HEAD"]).trim()
  }
  say(events: ObserveEvent[], minutes = 0) {
    return observe(this.friends, this.living, { room: { id: ROOM, name: "Hikes", kind: "group" }, events, now: new Date(at(minutes)) })
  }
  async said() {
    return (await this.living.getRoom(ROOM))!.observations.map((o) => o.text)
  }
  async thinks() {
    return (await this.living.getImpressions(PAT)).map((item) => item.text).sort()
  }
  file(...names: string[]) {
    return join(this.friendsDir, ...names)
  }
}

/** The files a merge of the two can't settle, as Ouro's sync finds them; when there are none, both copies get it. */
function sync(a: Copy, b: Copy): string[] {
  const [ours, theirs] = [a.commit(), b.commit()]
  if (ours === theirs) return []
  git(a.dir, ["fetch", "-q", b.dir, "main"])
  const out = git(a.dir, ["merge-tree", "--write-tree", "--stdin", "--no-messages", "-z", "-Xfind-renames"], `${ours} ${theirs}\n`).split("\0")
  if (out[0] === "0") return [...new Set(out.slice(2).flatMap((field) => field.split("\t").slice(1)))]
  const merged = git(a.dir, ["commit-tree", out[1], "-p", ours, "-p", theirs, "-m", "sync: merge"]).trim()
  git(a.dir, ["merge", "-q", "--ff-only", merged])
  git(b.dir, ["fetch", "-q", a.dir, "main"])
  git(b.dir, ["merge", "-q", "--ff-only", "FETCH_HEAD"])
  return []
}

const thought = (text: string, more: Partial<Impression> = {}): Impression => ({ ...newImpression({ about: PAT, kind: "trait", text, basis: "stated", evidence: [], now: T0 }), ...more })
const add = (copy: Copy, ...items: Impression[]) => copy.living.updateImpressions(PAT, (list) => [...list, ...items])
const change = (copy: Copy, id: string, to: Partial<Impression>) => copy.living.updateImpressions(PAT, (list) => list.map((item) => (item.id === id ? { ...item, ...to } : item)))
const drop = (copy: Copy, id: string) => copy.living.updateImpressions(PAT, (list) => list.filter((item) => item.id !== id))

let a: Copy
let b: Copy
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "friends-copies-"))
  a = new Copy("a").open()
  await a.friends.put("pat", person)
  await a.say([{ type: "message", from: "pat", text: "who's in on Sunday?", at: at(0) }])
  await add(a, thought("likes early starts", { id: "i-early" }))
  a.commit()
  b = new Copy("b", a).open()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Both copies hold the same, after a second round in which neither learned anything. */
async function agree() {
  expect(await a.living.listRooms()).toEqual(await b.living.listRooms())
  expect(await a.living.listImpressions()).toEqual(await b.living.listImpressions())
  expect(await a.living.getState()).toEqual(await b.living.getState())
  expect(await a.living.getRhythm("pat")).toEqual(await b.living.getRhythm("pat"))
  expect(sync(a, b)).toEqual([])
}

describe("one friend's record on two copies", () => {
  const pat = async (copy: Copy) => (await copy.friends.get("pat"))!
  const save = async (copy: Copy, changes: Partial<FriendRecord>) => copy.friends.put("pat", { ...await pat(copy), ...changes })
  const note = (copy: Copy, key: string, content: string) => applyFriendNote(copy.friends, "pat", { type: "note", key, content, override: true })
  const count = (copy: Copy, tokens: number, usageId?: string) =>
    accumulateFriendTokens(copy.friends, "pat", { input_tokens: 0, output_tokens: tokens, total_tokens: tokens, reasoning_tokens: 0, usageId })

  it("keeps both the tea and the chess note without a manual merge", async () => {
    expect(await note(a, "drink", "tea")).toMatchObject({ ok: true })
    expect(await note(b, "game", "chess")).toMatchObject({ ok: true })
    expect(sync(a, b)).toEqual([])
    for (const copy of [a, b]) {
      expect((await copy.open().friends.get("pat"))?.notes).toMatchObject({ drink: { value: "tea" }, game: { value: "chess" } })
    }
  })

  it("does not activate friend union or write snapshots simply by opening the ordinary stores", async () => {
    const copy = new Copy("ordinary")
    const friends = new FileFriendStore(copy.friendsDir)
    new FileLivingStore(copy.friendsDir)
    await friends.put("pat", person)
    expect(git(copy.dir, ["check-attr", "merge", "--", "friends/pat.json"])).toContain("unspecified")
    expect(JSON.parse(readFileSync(copy.file("pat.json"), "utf8"))).not.toHaveProperty("_sync")
    const rolledBack = new FileFriendStore(a.friendsDir)
    const before = readFileSync(a.file("pat.json"), "utf8")
    expect(await rolledBack.get("pat")).toEqual(await pat(a))
    await expect(rolledBack.put("pat", person)).rejects.toThrow(/shared/)
    await expect(rolledBack.delete("pat")).rejects.toThrow(/shared/)
    expect(readFileSync(a.file("pat.json"), "utf8")).toBe(before)
  })

  it("joins policy keys across unrelated writes and only keeps one copy of the same note", async () => {
    const pref = (value: string) => ({ value, source: "Pat", version: 1, provenance: "stated" as const })
    await save(a, {
      updatedAt: at(1), notes: { likes: { value: "tea", savedAt: at(1), shareable: true }, game: { value: "chess", savedAt: at(1), shareable: true } },
      relationshipPolicy: { schemaVersion: 1, version: 4, preferences: { tone: { ...pref("brief"), version: 3 } } },
    })
    await save(b, {
      updatedAt: at(2), notes: { likes: { value: "tea", savedAt: at(2) }, game: { value: "chess", savedAt: at(2), shareable: true } },
      relationshipPolicy: { schemaVersion: 1, version: 2, preferences: { language: pref("French"), tone: pref("casual") } },
    })
    await count(b, 4)
    expect(sync(a, b)).toEqual([])
    const record = await pat(a)
    expect(record.relationshipPolicy).toEqual({ schemaVersion: 1, version: 4, preferences: { tone: { ...pref("brief"), version: 3 }, language: pref("French") } })
    expect(Object.keys(record.notes).sort()).toEqual(["game", "likes"])
    expect(record.notes.game.shareable).toBe(true)
    expect(record.notes.likes.savedAt).toBe(at(2))
    expect(record.notes.likes.shareable).not.toBe(true)
    await save(a, { relationshipPolicy: { schemaVersion: 1, version: 5, preferences: { tone: pref("brief") } } })
    await count(b, 5)
    expect(sync(b, a)).toEqual([])
    expect((await pat(b)).relationshipPolicy?.preferences).toEqual({ tone: pref("brief") })
  })

  it("retains the older copy's key history after a later note, another write and a cold read", async () => {
    const retiredDids = { "did:before": "did:now" }
    const current = { provider: "a2a-agent" as const, externalId: "did:now", linkedAt: at(0) }
    await save(a, { kind: "agent", externalIds: [current], agentMeta: {
      bundleName: "Pat", identity: { did: "did:now" }, familiarity: 0, sharedMissions: [], outcomes: [],
    } })
    expect(sync(a, b)).toEqual([])
    await save(a, { retiredDids, updatedAt: at(1) })
    await save(b, { notes: { drink: { value: "tea", savedAt: at(2) } }, updatedAt: at(2) })
    expect(sync(b, a)).toEqual([])
    expect(await pat(b)).toMatchObject({ retiredDids, updatedAt: at(2), notes: { drink: { value: "tea" } } })
    expect(await note(a, "game", "chess")).toMatchObject({ ok: true })
    expect(JSON.parse(readFileSync(a.file("pat.json"), "utf8")).retiredDids).toEqual(retiredDids)
    expect(sync(a, b)).toEqual([])
    for (const copy of [a, b]) {
      expect((await copy.open().friends.findByExternalId("a2a-agent", "did:now"))?.retiredDids).toEqual(retiredDids)
      expect(await copy.friends.findByExternalId("a2a-agent", "did:before")).toBeNull()
    }
  })

  it("keeps the first pin time for the same peer and key, and refuses competing keys", async () => {
    const pin = { did: "did:pat", pinnedKey: "same-key", handle: "pat" }
    const peer = { bundleName: "Pat", sharedMissions: [], outcomes: [], familiarity: 0, a2a: { did: pin.did } }
    for (const [copy, minute] of [[a, 2], [b, 1]] as const) {
      await save(copy, { kind: "agent", agentMeta: { ...peer, identity: { ...pin, pinnedAt: at(minute) } } })
    }
    expect(sync(a, b)).toEqual([])
    const merged = readFileSync(a.file("pat.json"), "utf8")
    writeFileSync(b.file("pat.json"), merged.trim().split("\n").reverse().join("\n") + "\n")
    for (const copy of [a, b]) expect((await pat(copy.open())).agentMeta?.identity).toEqual({ ...pin, pinnedAt: at(1) })
    await note(a, "drink", "tea")
    writeFileSync(a.file("pat.json"), merged + readFileSync(a.file("pat.json"), "utf8"))
    expect((await pat(a)).agentMeta?.identity).toEqual({ ...pin, pinnedAt: at(1) })
    await save(a, { agentMeta: { ...peer, identity: { ...pin, pinnedKey: "left", pinnedAt: at(3) } } })
    await save(b, { agentMeta: { ...peer, identity: { ...pin, pinnedKey: "right", pinnedAt: at(4) } } })
    expect(sync(b, a)).toEqual([])
    for (const copy of [a, b]) await expect(pat(copy)).rejects.toThrow(/identity/)
  })

  it("allows only reductions in access and unlinks above a merged record's history budget", async () => {
    const handle = { provider: "github" as const, externalId: "pat", linkedAt: at(0) }
    await a.friends.claimExternalId({ target: { kind: "link", friendId: "pat" }, externalId: handle })
    await setFriendTrust(a.friends, "pat", "family")
    await setFriendAccess(a.friends, "pat", { admissionState: "active", capabilityProfileId: "full", initiativePolicy: "proactive" })
    expect(sync(a, b)).toEqual([])
    await count(a, 3, "one")
    await count(b, 5, "two")
    const metadataSize = (copy: Copy) => Buffer.byteLength(JSON.stringify(JSON.parse(readFileSync(copy.file("pat.json"), "utf8"))._sync))
    const maxSyncBytes = Math.max(metadataSize(a), metadataSize(b))
    expect(sync(a, b)).toEqual([])
    const raw = readFileSync(a.file("pat.json"), "utf8")
    const limited = () => new FileFriendStore(a.friendsDir, { sharedRecords: 1, maxSyncBytes })
    a.friends = limited()
    await expect(count(a, 9, "three")).rejects.toThrow(/metadata/)
    await expect(a.friends.put("pat", { ...await pat(a), admissionState: "revoked", totalTokens: 0 }, { accessDecision: true })).rejects.toThrow(/metadata/)
    expect(readFileSync(a.file("pat.json"), "utf8")).toBe(raw)
    expect(await setFriendAccess(a.friends, "pat", { admissionState: "revoked" })).toMatchObject({ ok: true })
    expect(metadataSize(a)).toBeGreaterThan(maxSyncBytes)
    await expect(setFriendAccess(limited(), "pat", { admissionState: "active", initiativePolicy: "none" })).rejects.toThrow(/metadata/)
    expect(await setFriendAccess(limited(), "pat", { capabilityProfileId: null, initiativePolicy: "none" })).toMatchObject({ ok: true })
    expect(await setFriendTrust(limited(), "pat", "stranger")).toMatchObject({ ok: true })
    await expect(setFriendTrust(limited(), "pat", "family")).rejects.toThrow(/metadata/)
    expect(await unlinkExternalId(limited(), "pat", handle)).toMatchObject({ status: "unlinked" })
    await note(b, "drink", "tea")
    expect(sync(b, a)).toEqual([])
    writeFileSync(a.file("pat.json"), raw + readFileSync(a.file("pat.json"), "utf8"))
    const after = (await limited().get("pat"))!
    expect(after).toMatchObject({ trustLevel: "stranger", admissionState: "revoked", initiativePolicy: "none", externalIds: [], totalTokens: 8, notes: { drink: { value: "tea" } } })
    expect(after.capabilityProfileId).toBeUndefined()
    expect(await limited().findByExternalId("github", "pat")).toBeNull()
    expect(await count(a, 5, "two")).toBe(false)
  })

  it("does not roll a pin back when another copy changed the mailbox or bundle name", async () => {
    const peer = { bundleName: "Pat", sharedMissions: [], outcomes: [], familiarity: 0, identity: { did: "did:old", pinnedKey: "old" }, a2a: { did: "did:old" } }
    await save(a, { kind: "agent", agentMeta: peer })
    expect(sync(a, b)).toEqual([])
    const pin = { did: "did:old", pinnedKey: "new" }
    const mailbox = { repo: "demo", selfOutboxAgentId: "pat" }
    await save(a, { agentMeta: { ...peer, identity: pin, a2a: { did: pin.did } } })
    await save(b, { agentMeta: { ...peer, bundleName: "A", mailbox } })
    expect(sync(b, a)).toEqual([])
    expect((await pat(a)).agentMeta).toMatchObject({ identity: pin, a2a: { did: pin.did }, bundleName: "A", mailbox })
    const rotated = { did: "did:new", pinnedKey: "replacement" }
    await save(a, { agentMeta: { ...peer, identity: rotated, a2a: { did: rotated.did } } })
    await save(b, { agentMeta: { ...(await pat(b)).agentMeta!, mailbox: { ...mailbox, repo: "old-peer" } } })
    expect(sync(a, b)).toEqual([])
    expect((await pat(a)).agentMeta?.identity).toEqual(rotated)
    expect((await pat(b)).agentMeta?.mailbox).toBeUndefined()
    const meta = (await pat(a)).agentMeta!
    await save(a, { agentMeta: { ...meta, identity: { ...rotated, pinnedKey: "left" } } })
    await save(b, { agentMeta: { ...meta, identity: { ...rotated, pinnedKey: "right" } } })
    expect(sync(a, b)).toEqual([])
    for (const copy of [a, b]) await expect(pat(copy)).rejects.toThrow(/identity/)
  })

  it("starts from the same pre-generation file without opening a living store or counting its tokens twice", async () => {
    const first = new Copy("legacy")
    writeFileSync(first.file("pat.json"), JSON.stringify({ ...(person as object), totalTokens: 10 }, null, 2))
    first.commit()
    const second = new Copy("legacy-copy", first)
    for (const copy of [first, second]) copy.openShared()
    await count(first, 2)
    await count(second, 3)
    expect(sync(first, second)).toEqual([])
    expect(await pat(first)).toMatchObject({ totalTokens: 15, recordGeneration: 2 })
    expect(await pat(first)).toEqual(await pat(second))
  })

  it("keeps both versions of a shared key, then respects a correction and a deletion even on replay", async () => {
    await note(a, "likes", "tea")
    await note(b, "likes", "chess")
    expect(sync(a, b)).toEqual([])
    const merged = readFileSync(a.file("pat.json"), "utf8")
    const both = (await pat(a)).notes
    expect(Object.values(both).map((n) => n.value).sort()).toEqual(["chess", "tea"])
    await save(a, { notes: {} })
    await note(b, "likes", "coffee")
    await note(b, "city", "Dublin")
    expect(sync(b, a)).toEqual([])
    expect(Object.keys((await pat(a)).notes)).toEqual(["city"])
    await note(a, "city", "Cork")
    await note(a, "likes", "maps")
    const newer = readFileSync(a.file("pat.json"), "utf8")
    for (const text of [merged + newer, newer + merged]) {
      writeFileSync(a.file("pat.json"), text)
      const kept = (await pat(a)).notes
      expect(Object.values(kept).map((n) => n.value).sort()).toEqual(["Cork", "maps"])
    }
  })

  it("keeps links in both tenants and does not let a stale copy or claim undo an unlink", async () => {
    const old = { provider: "github" as const, externalId: "old", linkedAt: at(0) }
    const target = { kind: "link" as const, friendId: "pat" }
    await a.friends.claimExternalId({ target, externalId: old })
    expect(sync(a, b)).toEqual([])
    const claims = a.file("_external-id-claims")
    const journal = join(claims, readdirSync(claims)[0])
    const stale = readFileSync(journal)
    expect(await unlinkExternalId(a.friends, "pat", old)).toMatchObject({ status: "unlinked" })
    for (const [copy, tenantId] of [[a, "one"], [b, "two"]] as const) {
      await linkExternalId(copy.friends, "pat", { provider: "aad", externalId: "p", tenantId })
    }
    expect(sync(a, b)).toEqual([])
    mkdirSync(claims, { recursive: true, mode: 0o700 })
    writeFileSync(journal, stale, { mode: 0o600 })
    for (const copy of [a, b]) {
      expect(await copy.open().friends.findByExternalId("github", "old")).toBeNull()
      expect((await copy.friends.listAll())[0].externalIds.map((id) => id.tenantId).sort()).toEqual(["one", "two"])
      expect((await copy.friends.findByExternalId("aad", "p", "two"))?.id).toBe("pat")
    }
    const before = readFileSync(a.file("pat.json"), "utf8")
    const sender = new FriendResolver(a.friends, { provider: "github", externalId: "old", displayName: "New sender", channel: "cli" })
    await expect(sender.resolve()).rejects.toThrow(/unlinked/)
    await a.friends.put("alex", { ...await pat(a), id: "alex", name: "Alex", externalIds: [], trustLevel: "stranger" })
    await expect(a.friends.claimExternalId({ target: { kind: "link", friendId: "alex" }, externalId: old })).rejects.toThrow(/unlinked/)
    await expect(save(a, { externalIds: [...(await pat(a)).externalIds, old] })).rejects.toThrow(/unlinked/)
    expect(readFileSync(a.file("pat.json"), "utf8")).toBe(before)
    expect(await a.friends.findByExternalId("github", "old")).toBeNull()
    await a.friends.claimExternalId({ target, externalId: { ...old, externalId: "other" } })
    expect(await a.friends.findByExternalId("github", "old")).toBeNull()
    await a.friends.claimExternalId({ target, externalId: old })
    expect((await a.friends.findByExternalId("github", "old"))?.id).toBe("pat")
    await unlinkExternalId(a.friends, "pat", old)
    expect(await linkExternalId(a.friends, "pat", old)).toMatchObject({ status: "linked" })
    expect((await a.open().friends.findByExternalId("github", "old"))?.id).toBe("pat")
  })

  it("takes the lower standing, keeps revocation and rejects a pre-merge write, even after many other edits", async () => {
    await setFriendTrust(a.friends, "pat", "acquaintance")
    await setFriendAccess(a.friends, "pat", { admissionState: "revoked" })
    await setFriendTrust(b.friends, "pat", "family")
    await setFriendAccess(b.friends, "pat", { admissionState: "active", initiativePolicy: "proactive", capabilityProfileId: "full" })
    await note(b, "game", "chess")
    const stale = await pat(b)
    expect(sync(a, b)).toEqual([])
    await expect(b.friends.put("pat", stale, { expectedGeneration: stale.recordGeneration })).rejects.toMatchObject({ code: "stale_record" })
    const joined = await pat(a)
    expect(joined).toMatchObject({ trustLevel: "acquaintance", role: "acquaintance", admissionState: "revoked", initiativePolicy: "none" })
    expect(joined.capabilityProfileId).toBeUndefined()
    expect(await pat(b)).toEqual(joined)
    await setFriendTrust(a.friends, "pat", "friend")
    await note(b, "drink", "tea")
    expect(sync(b, a)).toEqual([])
    expect((await pat(b)).trustLevel).toBe("friend")
  })

  it("does not promote a newly linked handle or override an explicit decision to keep someone at friend", async () => {
    await linkExternalId(a.friends, "pat", { provider: "local", externalId: "pat-local" })
    await setFriendTrust(b.friends, "pat", "family")
    expect(sync(a, b)).toEqual([])
    expect((await a.friends.findByExternalId("local", "pat-local"))?.trustLevel).toBe("friend")
    await setFriendTrust(a.friends, "pat", "friend")
    await setFriendTrust(b.friends, "pat", "family")
    expect(sync(b, a)).toEqual([])
    expect((await pat(b)).trustLevel).toBe("friend")
  })

  it("refuses a binding to two different friends instead of granting access by file order", async () => {
    await a.friends.put("alex", { ...await pat(a), id: "alex", name: "Alex", trustLevel: "family" })
    await setFriendTrust(a.friends, "pat", "stranger")
    expect(sync(a, b)).toEqual([])
    const link = { provider: "github" as const, externalId: "shared" }
    await linkExternalId(a.friends, "alex", link)
    await linkExternalId(b.friends, "pat", link)
    expect(sync(b, a)).toEqual([])
    for (const copy of [a, b]) await expect(copy.open().friends.findByExternalId("github", "shared")).rejects.toMatchObject({ code: "ambiguous_identity" })
  })

  it("counts the shared history once, two equal turns twice and the same identified use once across restarts", async () => {
    await count(a, 13)
    expect(sync(a, b)).toEqual([])
    for (const copy of [a, b]) {
      await count(copy, 7)
      await count(copy, 11, "same-turn")
    }
    expect(sync(a, b)).toEqual([])
    const earlier = readFileSync(b.file("pat.json"), "utf8")
    expect((await pat(a)).totalTokens).toBe(38)
    expect(await count(a.open(), 11, "same-turn")).toBe(false)
    await count(a, 3)
    await count(b, 5)
    expect(sync(b, a)).toEqual([])
    const later = readFileSync(b.file("pat.json"), "utf8")
    writeFileSync(b.file("pat.json"), earlier + later + later)
    expect((await pat(b)).totalTokens).toBe(46)
    expect(await pat(b)).toEqual(await pat(a))
  })

  it("preserves separate outcomes, missions and familiarity without duplicating the common outcome", async () => {
    await save(a, { kind: "agent", agentMeta: { bundleName: "Pat", outcomes: [], sharedMissions: [], familiarity: 0 } })
    await recordRelationshipOutcome(a.friends, "pat", { missionId: "shared", result: "success" })
    expect(sync(a, b)).toEqual([])
    await recordRelationshipOutcome(a.friends, "pat", { missionId: "one", result: "partial" }, 2)
    await recordRelationshipOutcome(b.friends, "pat", { missionId: "two", result: "failed" }, -1)
    expect(sync(a, b)).toEqual([])
    const agent = (await pat(a)).agentMeta!
    expect(agent.outcomes.map((outcome) => outcome.missionId).sort()).toEqual(["one", "shared", "two"])
    expect(agent.sharedMissions.sort()).toEqual(["one", "shared", "two"])
    expect(agent.familiarity).toEqual(2)
    expect(await pat(a)).toEqual(await pat(b))
  })

  it("keeps one version per peer, mission and timestamp when imports arrive at different times", async () => {
    const entry = (by: string, minutes: number, timestamp = at(0)) => ({
      missionId: "trip", result: "success" as const, timestamp, assertedBy: { agentId: by }, importedAt: at(minutes),
    })
    await save(a, { importedOutcomes: { peer: [entry("peer", 1), entry("peer", 3, at(2))], other: [entry("other", 1)] } })
    await save(b, { importedOutcomes: { peer: [{ ...entry("peer", 4), note: "corrected" }] } })
    expect(sync(a, b)).toEqual([])
    const raw = readFileSync(a.file("pat.json"), "utf8")
    const expected = { peer: [entry("peer", 3, at(2)), { ...entry("peer", 4), note: "corrected" }], other: [entry("other", 1)] }
    for (const copy of [a, b]) expect((await pat(copy)).importedOutcomes).toEqual(expected)
    await note(a, "drink", "tea")
    writeFileSync(a.file("pat.json"), raw + readFileSync(a.file("pat.json"), "utf8"))
    expect((await pat(a)).importedOutcomes).toEqual(expected)
  })

  it.each(["removal first", "correction first"])("keeps an explicit removal when the same write refills a full peer slot, %s", async (order) => {
    const peer = Array.from({ length: MAX_IMPORTED_OUTCOMES_PER_PEER }, (_, i) => ({
      missionId: `trip-${i}`, timestamp: at(0), result: "partial" as const, importedAt: at(i), assertedBy: { agentId: "peer" },
    }))
    const original = { ...await pat(a), id: "full", name: "Full", importedOutcomes: { peer } }
    await a.friends.put("full", original)
    expect(sync(a, b)).toEqual([])
    const baseline = readFileSync(a.file("full.json"), "utf8")
    // Same size and same event as the eviction case. This time the writer explicitly removed it.
    const replacement = { ...peer[0], missionId: "added", importedAt: at(300) }
    const correction = { ...peer[0], result: "success" as const, importedAt: at(301) }
    const kept = [...peer.slice(1), replacement]
    await a.friends.put("full", { ...original, importedOutcomes: { peer: kept } })
    await b.friends.put("full", { ...original, importedOutcomes: { peer: [...peer.slice(1), correction] } })
    expect(order === "removal first" ? sync(a, b) : sync(b, a)).toEqual([])
    const raw = readFileSync(a.file("full.json"), "utf8")
    for (const copy of [a, b]) {
      const joined = (await copy.open().friends.get("full"))!
      expect(joined.importedOutcomes?.peer.some((o) => o.missionId === "trip-0")).toBe(false)
      expect(joined.importedOutcomes?.peer).toEqual(kept)
      await copy.friends.put("full", joined)
      const compact = readFileSync(copy.file("full.json"), "utf8")
      writeFileSync(copy.file("full.json"), copy === a ? baseline + raw + compact : compact + raw + baseline)
      expect((await copy.open().friends.get("full"))?.importedOutcomes?.peer).toEqual(kept)
    }
  })

  it("keeps a fresh reimport when the other copy evicted its old version at capacity", async () => {
    const externalIds = [{ provider: "github" as const, externalId: "pat", linkedAt: at(0) }]
    const peer = Array.from({ length: MAX_IMPORTED_OUTCOMES_PER_PEER }, (_, i) => ({
      missionId: `trip-${i}`, timestamp: at(0), result: "partial" as const, importedAt: at(i), assertedBy: { agentId: "peer" },
    }))
    const key = "full"
    await a.friends.put(key, { ...await pat(a), id: key, name: "Full", externalIds, importedOutcomes: { peer } })
    expect(sync(a, b)).toEqual([])
    const baseline = readFileSync(a.file("full.json"), "utf8")
    const incoming = (copy: Copy, missionId: string) => importProfileShare(copy.friends, {
      fromAgentId: "peer", trustOfSource: "friend",
      envelope: { fromAgentId: "peer", subject: { externalIds, displayName: "Full" }, issuedAt: at(0), scope: "outcomes",
        outcomes: [{ missionId, result: "success", timestamp: at(0) }] },
    })
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(at(300)) })
    try {
      expect(await incoming(a, "added")).toMatchObject({ status: "imported", importedOutcomes: 1 })
      vi.setSystemTime(new Date(at(301)))
      expect(await incoming(b, "trip-0")).toMatchObject({ status: "imported", importedOutcomes: 1 })
    } finally {
      vi.useRealTimers()
    }
    const slot = async (copy: Copy) => (await copy.friends.get(key))!.importedOutcomes!.peer
    const evicted = readFileSync(a.file("full.json"), "utf8")
    writeFileSync(a.file("full.json"), baseline + evicted)
    expect((await slot(a)).some((o) => o.missionId === "trip-0")).toBe(false)
    writeFileSync(a.file("full.json"), evicted)
    expect(sync(a, b)).toEqual([])
    const raw = readFileSync(a.file("full.json"), "utf8")
    writeFileSync(b.file("full.json"), raw.trim().split("\n").reverse().join("\n") + "\n")
    for (const copy of [a, b]) {
      const joined = await slot(copy)
      expect(joined.filter((o) => o.missionId === "trip-0")).toMatchObject([{ result: "success", importedAt: at(301) }])
      expect(joined.at(-2)?.missionId).toBe("added")
      expect(joined).toHaveLength(MAX_IMPORTED_OUTCOMES_PER_PEER)
      expect(joined[0].missionId).toBe("trip-2")
    }
    await a.friends.put(key, (await a.friends.get(key))!)
    writeFileSync(a.file("full.json"), raw + readFileSync(a.file("full.json"), "utf8"))
    expect(await slot(a.open())).toEqual(await slot(b))
    const joined = (await a.friends.get(key))!
    await a.friends.put(key, { ...joined, importedOutcomes: { peer: (await slot(a)).slice(0, -1) } })
    writeFileSync(a.file("full.json"), readFileSync(a.file("full.json"), "utf8") + raw)
    expect((await slot(a)).some((o) => o.missionId === "trip-0")).toBe(false)
  })

  it("caps a merged peer's imported outcomes without evicting another peer's entries", async () => {
    const make = (start: number, length: number, by: string) => Array.from({ length }, (_, index) => ({
      missionId: `trip-${start + index}`, timestamp: at(0), result: "partial" as const, importedAt: at(start + index), assertedBy: { agentId: by },
    }))
    const half = MAX_IMPORTED_OUTCOMES_PER_PEER / 2
    await save(a, { importedOutcomes: { peer: make(0, half + 2, "peer"), other: make(0, 1, "other") } })
    await save(b, { importedOutcomes: { peer: make(half + 2, half, "peer") } })
    expect(sync(b, a)).toEqual([])
    const expected = { peer: make(2, MAX_IMPORTED_OUTCOMES_PER_PEER, "peer"), other: make(0, 1, "other") }
    for (const copy of [a, b]) expect((await pat(copy)).importedOutcomes).toEqual(expected)
  })

  it("keeps imported facts separate from local facts and refuses a disputed delegation", async () => {
    const grant = { scope: "principal_commands" as const, grantedAt: at(0), source: "synthetic" }
    await save(a, { trustLevel: "family", delegationGrant: grant })
    expect(sync(a, b)).toEqual([])
    for (const [copy, by] of [[a, "one"], [b, "two"]] as const) {
      const assertedBy = { agentId: by }
      await save(copy, {
        connections: [{ name: by, relationship: "friend" }], tenantMemberships: [by],
        importedNotes: { [by]: { drink: { value: by, importedAt: at(1), assertedBy } } },
        importedExternalIds: [{ provider: "github", externalId: by, importedAt: at(1), assertedBy }],
        importedOutcomes: { [by]: [{ missionId: by, result: "success", timestamp: at(0), importedAt: at(1), assertedBy }] },
      })
    }
    await save(a, { delegationGrant: undefined })
    await setFriendTrust(b.friends, "pat", "family")
    expect(sync(a, b)).toEqual([])
    const record = await pat(a)
    expect(record).toEqual(await pat(b))
    expect(record.delegationGrant).toBeUndefined()
    expect(record.connections?.map((c) => c.name)).toEqual(["one", "two"])
    expect(record.tenantMemberships).toEqual(["one", "two"])
    expect(record.notes).toEqual({})
    expect(record.agentMeta).toBeUndefined()
    expect(record.importedExternalIds).toHaveLength(2)
    for (const by of ["one", "two"]) {
      expect(record.importedNotes?.[by].drink.value).toBe(by)
      expect(record.importedOutcomes?.[by][0].missionId).toBe(by)
      expect(await b.friends.findByExternalId("github", by)).toBeNull()
    }
  })
})

describe("what two copies each heard", () => {
  it("keeps both sides' messages, in the order they were said, over several rounds", async () => {
    for (const round of [1, 2, 3]) {
      await a.say([{ type: "message", from: "pat", text: `a${round}`, at: at(round * 10) }], round * 10)
      await b.say([{ type: "message", from: "pat", text: `b${round}`, at: at(round * 10 + 1) }], round * 10 + 1)
      expect(sync(a, b)).toEqual([])
    }
    expect(await a.said()).toEqual(["who's in on Sunday?", "a1", "b1", "a2", "b2", "a3", "b3"])
    const ids = (await a.living.getRoom(ROOM))!.observations.map((o) => o.id)
    expect(new Set(ids).size).toBe(7)
    expect(await a.living.getRhythm("pat")).toMatchObject({ messages: 7, lastSeenAt: at(31) })
    await agree()
  })

  it("keeps a room both only just met, and one message both heard once", async () => {
    const both: ObserveEvent = { type: "message", from: "pat", messageId: "m1", text: "hello you two", at: at(5) }
    await a.say([both], 5)
    await b.say([{ ...both, at: at(6) }, { type: "message", from: "pat", text: "and you", at: at(7) }], 7)
    for (const copy of [a, b]) await observe(copy.friends, copy.living, { room: { id: "dm:new" }, events: [{ type: "message", from: "pat", text: copy.dir === a.dir ? "to a" : "to b", at: at(8) }], now: T0 })
    expect(sync(a, b)).toEqual([])
    expect(await a.said()).toEqual(["who's in on Sunday?", "hello you two", "and you"])
    expect((await b.living.getRoom("dm:new"))!.observations.map((o) => o.text).sort()).toEqual(["to a", "to b"])
    await agree()
  })

  it("keeps both sides of a full room", async () => {
    const many = Array.from({ length: 499 }, (_, n): ObserveEvent => ({ type: "message", from: "pat", text: `m${n}`, at: at(1 + n) }))
    await a.say(many)
    expect(sync(a, b)).toEqual([])
    await a.say([1, 2, 3].map((n) => ({ type: "message", from: "pat", text: `a${n}`, at: at(600 + n) })))
    await b.say([1, 2, 3, 4, 5].map((n) => ({ type: "message", from: "pat", text: `b${n}`, at: at(610 + n) })))
    await a.living.updateRoom(ROOM, (room) => ({ ...room!, lastReflectedAt: at(600) }))
    expect(sync(a, b)).toEqual([])
    const said = await b.said()
    expect(said).toHaveLength(500)
    expect(said.slice(-8)).toEqual(["a1", "a2", "a3", "b1", "b2", "b3", "b4", "b5"])
    await agree()
  })

  it("remembers what one copy has read, and what each was told of the room", async () => {
    await a.living.updateRoom(ROOM, (room) => ({ ...room!, lastReflectedAt: at(1), timeZone: "Europe/Dublin" }))
    await b.say([{ type: "message", from: "pat", text: "more", at: at(2) }], 2)
    expect(sync(a, b)).toEqual([])
    expect(await b.living.getRoom(ROOM)).toMatchObject({ lastReflectedAt: at(1), timeZone: "Europe/Dublin" })
    // Each reads on by itself: what only one has read is read again.
    await a.living.updateRoom(ROOM, (room) => ({ ...room!, lastReflectedAt: at(5) }))
    await b.living.updateRoom(ROOM, (room) => ({ ...room!, lastReflectedAt: at(4), briefedUntil: at(4), briefed: { x: at(4) } }))
    expect(sync(a, b)).toEqual([])
    const room = (await a.living.getRoom(ROOM))!
    expect(room.lastReflectedAt).toBe(at(4))
    expect([room.briefedUntil, room.briefed]).toEqual([undefined, undefined])
    await agree()
  })

  it("keeps a forgotten message forgotten, and out of what the other copy quotes", async () => {
    const heard = (await a.living.getRoom(ROOM))!.observations[0]
    await add(a, thought("plans Sundays", { id: "i-sundays", evidence: [{ room: ROOM, observationId: heard.id, at: heard.at, quote: heard.text }] }))
    expect(sync(a, b)).toEqual([])
    expect((await forget(a.friends, a.living, { about: PAT, impression: "i-sundays" })).ok).toBe(true)
    await add(b, thought("hikes", { id: "i-hikes", evidence: [{ room: ROOM, observationId: heard.id, at: heard.at, quote: heard.text }] }))
    await b.say([{ type: "message", from: "pat", text: "still on?", at: at(3) }], 3)
    expect(sync(a, b)).toEqual([])
    for (const copy of [a, b]) {
      expect(await copy.said()).toEqual(["still on?"])
      expect(await copy.living.getImpressions(PAT)).toMatchObject([{ id: "i-early" }, { id: "i-hikes", evidence: [] }])
      for (const dir of ["_rooms", "_impressions"]) for (const name of readdirSync(copy.file(dir))) expect(readFileSync(copy.file(dir, name), "utf8")).not.toContain("who's in")
    }
    await agree()
  })
})

describe("what two copies each came to think", () => {
  it("keeps both sides' entries, and one of an entry both have", async () => {
    await add(a, thought("allergic to nuts"), thought("same on both", { id: "i-same" }))
    await add(b, thought("don't text before nine", { kind: "limit" }), thought("same on both", { id: "i-same" }))
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["allergic to nuts", "don't text before nine", "likes early starts", "same on both"])
    await agree()
  })

  it("keeps a lifted limit lifted, also when the other copy touched it or is behind", async () => {
    await add(a, thought("not before the 4th", { id: "i-limit", kind: "limit", secret: true }))
    expect(sync(a, b)).toEqual([])
    const old = readdirSync(b.file("_impressions")).map((name) => [name, readFileSync(b.file("_impressions", name), "utf8")] as const)
    await drop(a, "i-limit")
    await change(b, "i-limit", { confirmations: 1, lastConfirmedAt: at(9) })
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual(["likes early starts"])
    // A copy that was off puts back its old file on top of the new one.
    const newer = old.map(([name]) => readFileSync(b.file("_impressions", name), "utf8"))
    old.forEach(([name, text], i) => writeFileSync(b.file("_impressions", name), renderLines([...parseLines<object>(newer[i]), ...parseLines<object>(text)])))
    expect(await b.thinks()).toEqual(["likes early starts"])
    // Nor is it in the file, for a harness that reads that by itself.
    for (const [name] of old) expect(JSON.parse(readFileSync(b.file("_impressions", name), "utf8")).filter((item: Impression) => item.kind === "limit")).toEqual([])
  })

  // ouroboros#3757: a copy can also be handed records in a note, while git is stopped or before it catches up.
  it.each([
    ["lifted", "note first"], ["lifted", "file first"], ["corrected", "note first"], ["corrected", "file first"],
  ])("isn't undone by an old note or an old file once a limit is %s, %s", async (how, first) => {
    const path = (copy: Copy) => copy.file("_impressions", readdirSync(copy.file("_impressions"))[0])
    const linesOf = (copy: Copy) => parseLines<ImpressionLine>(readFileSync(path(copy), "utf8"))
    const handOver = (copy: Copy, lines: ImpressionLine[]) => writeFileSync(path(copy), renderLines([...linesOf(copy), ...lines]))
    await add(a, thought("not before the 4th", { id: "i-limit", kind: "limit", saidBy: "pat" }))
    const note = linesOf(a).filter((line) => line.id === "i-limit")
    const [limit] = (await a.living.getImpressions(PAT)).filter((item) => item.id === "i-limit")

    // Git hasn't synced. The note brings the limit as it was written, and what b learned by itself stays.
    await add(b, thought("allergic to nuts", { id: "i-nuts" }))
    handOver(b, note)
    expect((await b.living.getImpressions(PAT)).filter((item) => item.kind === "limit")).toEqual([limit])
    const file = linesOf(b)

    await add(a, thought("plays chess", { id: "i-chess" }))
    if (how === "lifted") expect(await forget(a.friends, a.living, { about: PAT, impression: "i-limit", askedBy: "pat" })).toMatchObject({ ok: true })
    else expect(await correctImpression(a.friends, a.living, { about: PAT, text: "not before the 6th", replaces: "i-limit", now: new Date(at(1)) })).toMatchObject({ ok: true, after: { id: "i-limit" } })
    expect(sync(a, b)).toEqual([])

    const now = ["allergic to nuts", "likes early starts", ...(how === "lifted" ? [] : ["not before the 6th"]), "plays chess"]
    for (const old of first === "note first" ? [note, file] : [file, note]) {
      for (const copy of [a, b]) {
        handOver(copy, old)
        expect(await copy.thinks()).toEqual(now)
      }
    }
    await agree()
  })

  it("lets a correction replace the old words, and keeps both when each copy got its own", async () => {
    await add(a, thought("no calls", { id: "i-limit", kind: "limit" }))
    expect(sync(a, b)).toEqual([])
    const corrected = await correctImpression(a.friends, a.living, { about: PAT, text: "no calls after six", replaces: "i-limit", now: new Date(at(1)) })
    expect(corrected).toMatchObject({ ok: true, after: { id: "i-limit" } })
    await change(b, "i-limit", { confirmations: 1, lastConfirmedAt: at(9) })
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts", "no calls after six"])

    await change(a, "i-limit", { text: "no calls after seven", lastConfirmedAt: at(20) })
    await change(b, "i-limit", { text: "no calls on Sundays", lastConfirmedAt: at(21) })
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts", "no calls after seven", "no calls on Sundays"])
    await agree()
    const seven = (await a.living.getImpressions(PAT)).find((item) => item.text.endsWith("seven"))!
    expect(seven.id).toMatch(/^i-limit-[0-9a-f]{8}$/)
    await drop(a, seven.id)
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual(["likes early starts", "no calls on Sundays"])
  })

  it("joins what each side did to one entry", async () => {
    const evidence = (id: string, minutes: number) => ({ room: ROOM, observationId: id, at: at(minutes), quote: id })
    await add(a, thought("send the map", { id: "i-map", kind: "follow_up" }), thought("vegetarian", { id: "i-veg" }), thought("keep it quiet", { id: "i-quiet", kind: "limit" }))
    expect(sync(a, b)).toEqual([])
    await change(a, "i-map", { doneAt: at(3), ruledOutBy: "i-quiet" })
    await change(b, "i-map", { doneAt: at(4) })
    await change(a, "i-veg", { confirmations: 2, lastConfirmedAt: at(5), strength: 0.9, evidence: [evidence("x1", 1)] })
    await change(b, "i-veg", { contradictions: 1, lastContradictedAt: at(6), strength: 0.4, evidence: [evidence("x2", 2)] })
    await change(a, "i-quiet", { secret: false })
    await change(b, "i-quiet", { confirmations: 1 })
    expect(sync(a, b)).toEqual([])
    const by = new Map((await b.living.getImpressions(PAT)).map((item) => [item.id, item]))
    expect(by.get("i-map")).toMatchObject({ doneAt: at(3), ruledOutBy: "i-quiet" })
    expect(by.get("i-veg")).toMatchObject({ confirmations: 2, contradictions: 1, strength: 0.4, evidence: [{ quote: "x1" }, { quote: "x2" }] })
    expect(by.get("i-quiet")!.secret).toBeUndefined()
    await agree()
  })

  it("keeps only the newest place someone shared", async () => {
    const share = (copy: Copy, place: string, minutes: number) => copy.say([{ type: "message", from: "pat", text: `[shared location: ${place} ±3m]`, at: at(minutes) }], minutes)
    await share(a, "53.35,-6.26", 1)
    expect(sync(a, b)).toEqual([])
    await share(a, "53.27,-9.05", 2)
    await share(b, "51.90,-8.47", 3)
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts", "shared location 51.9,-8.47"])
    expect(readFileSync(a.file("_impressions", readdirSync(a.file("_impressions"))[0]), "utf8")).not.toContain("forgotten")
    await agree()
  })
})

describe("rhythms and dreaming", () => {
  it("adds up what each copy counted, and starts again once they are forgotten", async () => {
    await a.say([{ type: "message", from: "pat", text: "hi", at: at(1440) }], 1440)
    await b.say([{ type: "message", from: "pat", text: "ho", at: at(2880) }, { type: "message", from: "pat", text: "hum", at: at(2881) }], 2881)
    expect(sync(a, b)).toEqual([])
    expect(await a.living.getRhythm("pat")).toMatchObject({ messages: 4, activeDays: 3, lastSeenAt: at(2881) })
    // Two merges in a row leave two versions of a copy's own line.
    await a.say([{ type: "message", from: "pat", text: "x", at: at(2890) }], 2890)
    await b.say([{ type: "message", from: "pat", text: "y", at: at(2891) }], 2891)
    expect(sync(a, b)).toEqual([])
    expect(await b.living.getRhythm("pat")).toMatchObject({ messages: 6 })

    await a.living.deleteRhythm("pat")
    await b.say([{ type: "message", from: "pat", text: "z", at: at(2892) }], 2892)
    expect(sync(a, b)).toEqual([])
    expect(await a.living.getRhythm("pat")).toBeNull()
    await a.living.deleteRhythm("pat")
    await b.say([{ type: "message", from: "pat", text: "back", at: at(2893) }], 2893)
    expect(await b.living.getRhythm("pat")).toMatchObject({ messages: 1 })
    expect(sync(a, b)).toEqual([])
    await agree()
  })

  it("takes the rhythm set last and the latest dream", async () => {
    await a.living.putState({ dreamEveryHours: 12, lastDreamAt: at(1) })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await b.living.putState({ dreamEveryHours: 6, lastDreamAt: at(0) })
    expect(sync(a, b)).toEqual([])
    expect(await a.living.getState()).toEqual({ dreamEveryHours: 6, lastDreamAt: at(1) })
    await a.living.putState({ dreamEveryHours: 6, lastDreamAt: at(9) })
    await b.living.putState({ dreamEveryHours: 6, lastDreamAt: at(8) })
    expect(sync(a, b)).toEqual([])
    expect(await b.living.getState()).toEqual({ dreamEveryHours: 6, lastDreamAt: at(9) })
    await agree()
    expect(joinState([{ dreamEveryHours: 8, setAt: "" }, { dreamEveryHours: 4, setAt: "" }]).state.dreamEveryHours).toBe(4)
  })
})

describe("what one copy forgets or lets go while the other goes on", () => {
  const limit = (more: Partial<Impression> = {}) => thought("no calls after six", { id: "i-limit", kind: "limit", saidBy: "pat", secret: false, ...more })
  const shared = async (...items: Impression[]) => {
    await add(a, ...items)
    expect(sync(a, b)).toEqual([])
  }
  const dream = (copy: Copy, minutes: number) => reflect(copy.friends, copy.living, { depth: "deep", proposals: [], now: new Date(at(minutes)) })

  it("keeps a limit the other copy extended, and what it confirmed, when a dream lets the old one go", async () => {
    await shared(limit({ validUntil: at(1000) }), thought("likes tea", { id: "i-tea", basis: "inferred", strength: 0.06 }), thought("likes rain", { id: "i-rain", basis: "inferred", strength: 0.06 }))
    expect(await correctImpression(b.friends, b.living, { about: PAT, text: "no calls after six", replaces: "i-limit", askedBy: "pat", until: at(90 * DAY_MINUTES), now: new Date(at(900)) })).toMatchObject({ ok: true })
    await change(b, "i-tea", { basis: "stated", strength: 0.95, confirmations: 1, lastConfirmedAt: at(10 * DAY_MINUTES) })
    expect(await dream(a, 32 * DAY_MINUTES)).toMatchObject({ letGo: 3 })
    expect(sync(a, b)).toEqual([])
    const kept = (await a.living.getImpressions(PAT)).sort((x, y) => (x.id < y.id ? -1 : 1))
    expect(kept).toMatchObject([{ id: "i-early" }, { id: "i-limit", validUntil: at(90 * DAY_MINUTES) }, { id: "i-tea", confirmations: 1 }])
    await agree()
    // Only one copy changed it. Letting go of its predecessor didn't make the id ambiguous.
    expect(await forget(a.friends, a.living, { about: PAT, impression: "i-limit", askedBy: "pat" })).toMatchObject({ ok: true, impressions: 1 })
  })

  it.each(["expired first", "live first"])("still checks a bare id when the competing wording expired and a dream let it go before the first sync (%s)", async (order) => {
    await shared(limit())
    const who = { about: PAT, askedBy: "pat" }
    const early = await correctImpression(a.friends, a.living, { ...who, replaces: "i-limit", text: "no calls during lunch", now: new Date(at(1)), until: at(5) })
    const late = await correctImpression(b.friends, b.living, { ...who, replaces: "i-limit", text: "no calls on Sundays", now: new Date(at(2)) })
    if (!early.ok || !("after" in early) || !late.ok || !("after" in late)) throw new Error("expected two wordings")
    const id = early.after.id
    expect(await dream(a, 31 * DAY_MINUTES)).toMatchObject({ letGo: 1 })
    expect(order === "expired first" ? sync(a, b) : sync(b, a)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts", late.after.text])
    const file = a.file("_impressions", readdirSync(a.file("_impressions"))[0])
    const before = readFileSync(file, "utf8")
    expect(before).not.toContain('"split"')
    const lifted = await forget(a.friends, a.living, { ...who, impression: id })
    const corrected = await correctImpression(b.friends, b.living, { ...who, replaces: id, text: "no calls on Mondays" })
    const stale = { ok: false, status: "stale", choices: [{ id, text: late.after.text, version: late.after.version }] }
    expect([lifted, corrected]).toMatchObject([stale, stale])
    expect(readFileSync(file, "utf8")).toBe(before)
    expect(await b.thinks()).toEqual(await a.thinks())
    expect(await forget(a.friends, a.living, { ...who, impression: id, version: late.after.version })).toMatchObject({ ok: true, impressions: 1 })
  })

  it.each(["a first", "b first"])("checks the id reused from the same evidence after both versions expired before sync (%s)", async (order) => {
    const who = { about: PAT, askedBy: "pat" }
    await a.say([{ type: "message", from: "pat", text: "no calls", at: at(1) }], 1)
    const observationId = (await a.living.getRoom(ROOM))!.observations.at(-1)!.id
    const tell = (copy: Copy, minutes: number) => correctImpression(copy.friends, copy.living, {
      ...who, kind: "limit", text: "no calls", evidence: { room: ROOM, observationId }, now: new Date(at(minutes)),
    })
    const original = await tell(a, 1)
    if (!original.ok || !("after" in original)) throw new Error("expected a limit")
    expect(sync(a, b)).toEqual([])
    const id = original.after.id
    for (const [copy, text] of [[a, "no calls at lunch"], [b, "no calls at night"]] as const) {
      expect(await correctImpression(copy.friends, copy.living, { ...who, replaces: id, text, now: new Date(at(2)), until: at(5) })).toMatchObject({ after: { id } })
      expect(await dream(copy, 31 * DAY_MINUTES)).toMatchObject({ letGo: 1 })
    }
    expect(order === "a first" ? sync(a, b) : sync(b, a)).toEqual([])
    const next = await tell(a, 11)
    if (!next.ok || !("after" in next)) throw new Error("expected a restated limit")
    expect(next.after.id).toBe(id)
    expect(next.after.version).not.toBe(original.after.version)
    expect(sync(a, b)).toEqual([])
    const file = (copy: Copy) => readFileSync(copy.file("_impressions", readdirSync(copy.file("_impressions"))[0]), "utf8")
    const before = [file(a), file(b)]
    const lifted = await forget(a.friends, a.living, { ...who, impression: id })
    const corrected = await correctImpression(b.friends, b.living, { ...who, replaces: id, text: "no texts" })
    const stale = { ok: false, status: "stale", choices: [{ id, text: "no calls", version: next.after.version }] }
    expect([lifted, corrected]).toMatchObject([stale, stale])
    expect([file(a), file(b)]).toEqual(before)
    expect(await a.said()).toEqual(["who's in on Sunday?", "no calls"])
    expect(await forget(a.friends, a.living, { ...who, impression: id, version: next.after.version })).toMatchObject({ ok: true, impressions: 1 })
  })

  it("doesn't bring back what was over or corrected once a dream lets it go, though the other copy confirmed the old words", async () => {
    const cite = (id: string) => [{ room: ROOM, observationId: id }]
    const said = { type: "message", from: "pat" } as const
    await a.say([{ ...said, text: "the lift is being repaired", at: at(1) }], 1)
    const repair = (await a.living.getRoom(ROOM))!.observations.at(-1)!
    const evidence = [{ room: ROOM, observationId: repair.id, at: repair.at, quote: repair.text! }]
    await shared(
      thought("takes no deliveries", { id: "i-lift", kind: "norm", basis: "inferred", evidence }),
      thought("likes tea", { id: "i-tea", basis: "inferred" }),
      thought("likes rain", { id: "i-rain", basis: "inferred" }),
    )
    await b.say([{ ...said, text: "still no deliveries", at: at(5) }], 5)
    await change(b, "i-lift", { confirmations: 1, lastConfirmedAt: at(300 * DAY_MINUTES) })
    await change(b, "i-tea", { confirmations: 1, lastConfirmedAt: at(300 * DAY_MINUTES) })

    await a.say([{ ...said, text: "the lift works again", at: at(9) }], 9)
    const over = (await a.living.getRoom(ROOM))!.observations.at(-1)!
    expect(await reflect(a.friends, a.living, { room: ROOM, proposals: [{ op: "end", impressions: ["i-lift"], evidence: cite(over.id) }], now: new Date(at(10)) })).toMatchObject({ applied: { ended: 1 } })
    await change(a, "i-tea", { text: "likes coffee" })
    // It lets both go, on its own.
    for (const now of [400, 401]) await dream(a, now * DAY_MINUTES)
    expect(await a.thinks()).not.toContain("takes no deliveries")
    expect(await a.thinks()).not.toContain("likes coffee")

    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).not.toContain("takes no deliveries")
    expect(await b.thinks()).not.toContain("likes tea")
    await agree()
    // Taken up again, it is something new.
    expect(await b.thinks()).toEqual(["likes early starts"])
    await add(b, thought("likes tea", { id: "i-tea" }), thought("likes rain", { id: "i-rain" }))
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts", "likes rain", "likes tea"])
  })

  it("ends on both what one copy heard is over, and still knows the first words it came from", async () => {
    const heard = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ room: ROOM, observationId: `x${from + i}`, at: at(from + i), quote: `words ${from + i}` }))
    await shared(thought("no visitors", { id: "i-visit", kind: "norm", evidence: heard(1, 1) }))
    await change(a, "i-visit", { evidence: [...heard(1, 1), ...heard(6, 10)] })
    await change(b, "i-visit", { evidence: [...heard(1, 1), ...heard(6, 20)] })
    expect(sync(a, b)).toEqual([])
    const [visit] = (await a.living.getImpressions(PAT)).filter((item) => item.id === "i-visit")
    expect(visit.evidence.map((e) => e.observationId)).toEqual(["x1", "x15", "x20", "x21", "x22", "x23", "x24", "x25"])
    await change(a, "i-visit", { validUntil: at(30) })
    await change(b, "i-visit", { confirmations: 2, lastConfirmedAt: at(40) })
    expect(sync(a, b)).toEqual([])
    expect((await b.living.getImpressions(PAT)).filter((item) => item.kind === "norm")).toMatchObject([{ id: "i-visit", validUntil: at(30) }])
    await agree()
  })

  const pass = (copy: Copy, minutes: number, depth: "quick" | "deep", ...proposals: unknown[]) => reflect(copy.friends, copy.living, { depth, proposals, now: new Date(at(minutes)) })
  /** Pat says something on one copy; gives what cites it. */
  const says = async (copy: Copy, text: string, minutes: number) => {
    await copy.say([{ type: "message", from: "pat", text, at: at(minutes) }], minutes)
    const heard = (await copy.living.getRoom(ROOM))!.observations.find((o) => o.text === text)!
    return [{ room: ROOM, observationId: heard.id, at: heard.at, quote: text }]
  }

  it.each(["forget", "correct"])("won't %s the other copy's wording with an id read before sync", async (action) => {
    await shared(limit())
    const about = { about: PAT, askedBy: "pat" }
    const edit = async (copy: Copy, text: string, minutes: number) => {
      const [{ room, observationId }] = await says(copy, text, minutes)
      const result = await correctImpression(copy.friends, copy.living, { ...about, replaces: "i-limit", text, evidence: { room, observationId }, now: new Date(at(minutes)) })
      if (!result.ok || !("after" in result)) throw new Error("could not reword limit")
      return result.after
    }
    const first = await edit(a, "no calls on Sundays", 1)
    const second = await edit(b, "no calls on Mondays", 2)
    const read = await askImpressions(a.friends, a.living, about)
    if (!read.ok) throw new Error(read.message)
    const seen = read.impressions.find((item) => item.kind === "limit")!
    expect(seen.id).toBe(second.id)
    expect(sync(a, b)).toEqual([])
    const before = await a.living.listImpressions()
    const heard = await a.said()
    const text = "no calls on Tuesdays"
    const attempt = (version?: string) => action === "forget"
      ? forget(a.friends, a.living, { ...about, impression: seen.id, version })
      : correctImpression(a.friends, a.living, { ...about, replaces: seen.id, version, text })
    const stale = await attempt()
    expect(stale).toMatchObject({ ok: false, status: "stale" })
    if (stale.ok || stale.status !== "stale") throw new Error("expected a choice")
    expect(seen.version).toEqual(expect.any(String))
    expect(seen.version).toBe(first.version)
    expect(stale.choices).toHaveLength(2)
    const moved = stale.choices.find((item) => item.text === first.text)!
    expect(moved).toMatchObject({ id: expect.not.stringMatching(/^i-limit$/), version: seen.version })
    expect(stale.choices).toContainEqual(expect.objectContaining({ id: seen.id, version: second.version, text: second.text }))
    expect(await attempt(seen.version)).toEqual(stale)

    const call = (id: string, version?: string) => dispatchTool(a.friends, action, {
      ...PAT, askedBy: "pat", version, ...(action === "forget" ? { impression: id } : { replaces: id, text }),
    }, undefined, undefined, undefined, undefined, { store: a.living })
    expect(await call(seen.id, seen.version)).toEqual({ isError: true, result: stale })
    expect(await a.living.listImpressions()).toEqual(before)
    expect(await a.said()).toEqual(heard)
    expect(await call(moved.id, moved.version)).toMatchObject({ isError: false, result: { ok: true } })
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual(["likes early starts", second.text, ...(action === "correct" ? [text] : [])])
    expect(await b.said()).toContain(second.text)
    expect(await attempt()).toMatchObject({ ok: false, status: "stale" })
    expect(await attempt(second.version)).toMatchObject({ ok: true })
  })

  it("lets the next reflection end what one copy's dream made of something the other's dream ended", async () => {
    const evidence = await says(a, "the lift is out, leave parcels next door", 1)
    await shared(thought("no deliveries", { id: "i-1", kind: "norm", basis: "inferred", evidence }), thought("parcels go next door", { id: "i-2", kind: "norm", basis: "inferred", evidence }))
    await pass(b, 5, "deep", { op: "merge", impressions: ["i-1", "i-2"], text: "no deliveries, parcels next door" })
    const over = await says(a, "the lift works again", 9)
    expect(await pass(a, 10, "deep", { op: "end", impressions: ["i-1"], evidence: over })).toMatchObject({ applied: { ended: 1 }, letGo: 0 })
    expect(sync(a, b)).toEqual([])
    const brief = await reflect(b.friends, b.living, { depth: "deep", now: new Date(at(20)) })
    expect(brief.ok && "prompt" in brief && brief.prompt).toContain("# Already over")
    expect(await pass(b, 21, "deep", { op: "end", impressions: ["i-1"], evidence: over })).toMatchObject({ applied: { ended: 1 }, letGo: 1 })
    expect(sync(a, b)).toEqual([])
    expect(await pass(a, 30, "deep")).toMatchObject({ letGo: 1 })
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual(["likes early starts"])
  })

  it("keeps the limit that ruled out part of what the other copy's dream made, when another part was overtaken first", async () => {
    await shared(limit(), ...["call her Sunday", "phone on Sunday"].map((text, i) => thought(text, { id: `i-${i}`, kind: "follow_up" })))
    await pass(b, 5, "deep", { op: "merge", impressions: ["i-0", "i-1"] })
    await change(a, "i-0", { doneAt: at(6), overtakenBy: "o-9" })
    await pass(a, 7, "quick", { op: "rule_out", impression: "i-1", limit: "i-limit" })
    expect(sync(a, b)).toEqual([])
    expect((await b.living.getImpressions(PAT)).filter((item) => item.kind === "follow_up")).toMatchObject([{ id: "i-0", doneAt: at(6), overtakenBy: "o-9", ruledOutBy: "i-limit" }])
    await agree()
  })

  it("closes what one copy's dream made of a follow-up the other closed", async () => {
    await shared(limit(), ...["call her Sunday", "phone on Sunday"].map((text, i) => thought(text, { id: `i-${i}`, kind: "follow_up" })))
    await pass(b, 5, "deep", { op: "merge", impressions: ["i-0", "i-1"] })
    for (const [i, id] of ["i-0", "i-1"].entries()) await pass(a, 6 + i, "quick", { op: "rule_out", impression: id, limit: "i-limit" })
    expect(sync(a, b)).toEqual([])
    expect((await b.living.getImpressions(PAT)).filter((item) => item.kind === "follow_up")).toMatchObject([{ id: "i-0", doneAt: at(6), ruledOutBy: "i-limit" }])
    await agree()
  })

  it("keeps what one copy's dream had merged with something the other forgot", async () => {
    // Whichever of the two the dream's words went under.
    for (const [n, kept, gone] of [[1, "vegetarian", "getting divorced"], [2, "getting married", "vegan"]] as const) {
      const [first, second] = n === 1 ? [kept, gone] : [gone, kept]
      await shared(thought(first, { id: `i-${n}a` }), thought(second, { id: `i-${n}b` }))
      await pass(b, 5, "deep", { op: "merge", impressions: [`i-${n}a`, `i-${n}b`], text: `${kept}, ${gone}` })
      await drop(a, n === 1 ? "i-1b" : "i-2a")
      expect(sync(a, b)).toEqual([])
      const texts = await b.thinks()
      expect(texts).toContain(kept)
      expect(texts.filter((text) => text.includes(gone))).toEqual([])
      await agree()
    }
    // Forgotten as merged, nothing that was in it comes back, though the other copy still had it.
    await shared(thought("plays chess", { id: "i-3a" }), thought("plays go", { id: "i-3b" }))
    await pass(b, 6, "deep", { op: "merge", impressions: ["i-3a", "i-3b"], text: "plays board games" })
    await drop(b, "i-3a")
    await change(a, "i-3b", { confirmations: 1, lastConfirmedAt: at(50) })
    expect(sync(a, b)).toEqual([])
    expect((await a.thinks()).filter((text) => text.startsWith("plays"))).toEqual([])
    const line = (from?: string[]) => ({ id: "i-1", forgotten: at(1), versions: ["v1"], ...(from ? { from } : {}) })
    expect(joinImpressions([line(["i-2 v2"]), line(), line(["i-3 v3"])]).gone).toEqual([line(["i-2 v2", "i-3 v3"])])
  })

  it("doesn't take words against it, or that it's over, for someone saying it again once all was forgotten", async () => {
    const nuts = thought("allergic to nuts", { id: "i-nuts", evidence: await says(a, "I'm allergic to nuts", 5), lastConfirmedAt: at(5) })
    await add(a, nuts, { ...nuts, id: "i-lift", kind: "norm", text: "no deliveries" })
    await forget(b.friends, b.living, { about: PAT, askedBy: "pat", now: new Date(at(10)) })
    await pass(a, 12, "quick", { op: "contradict", impression: "i-nuts", evidence: await says(a, "I ate a walnut cake", 12) }, { op: "end", impressions: ["i-lift"], evidence: await says(a, "deliveries are fine", 13) })
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual([])
    await agree()
  })

  it("forgets what the other copy had only marked as over, but not when it was taken up again since", async () => {
    await shared(thought("avoids stairs", { id: "i-stairs", evidence: await says(a, "I'm on crutches", 1) }))
    await pass(a, 9, "quick", { op: "end", impressions: ["i-stairs"], evidence: await says(a, "crutches are gone", 9) })
    expect(await forget(b.friends, b.living, { about: PAT, impression: "i-stairs", askedBy: "pat" })).toMatchObject({ ok: true })
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts"])
    await add(a, thought("avoids stairs", { id: "i-stairs", evidence: await says(a, "crutches again", 20) }))
    const [again] = (await a.living.getImpressions(PAT)).filter((item) => item.text === "avoids stairs")
    expect(await pass(a, 30, "quick", { op: "end", impressions: [again.id], evidence: await says(a, "and gone again", 30) })).toMatchObject({ applied: { ended: 1 } })
    expect(sync(a, b)).toEqual([])
    expect((await b.living.getImpressions(PAT)).filter((item) => item.text === "avoids stairs")).toMatchObject([{ validUntil: at(30) }])
    await agree()
  })

  it("keeps something said again after the other copy heard it was over", async () => {
    await shared(thought("no deliveries", { id: "i-lift", kind: "norm", evidence: await says(a, "the lift is out, no deliveries", 1) }))
    await pass(a, 10, "quick", { op: "end", impressions: ["i-lift"], evidence: await says(a, "the lift works again", 9) })
    await pass(b, 61, "quick", { op: "confirm", impression: "i-lift", evidence: await says(b, "the lift broke again, no deliveries", 60) })
    expect(sync(a, b)).toEqual([])
    const live = async (copy: Copy) => (await copy.living.getImpressions(PAT)).filter((item) => item.kind === "norm" && !item.validUntil)
    expect(await live(a)).toMatchObject([{ text: "no deliveries", confirmations: 1 }])
    await agree()
    // Also once a dream let go of the one that was over.
    await dream(a, 70)
    expect(sync(a, b)).toEqual([])
    expect(await live(b)).toHaveLength(1)
    expect((await b.living.getImpressions(PAT)).filter((item) => item.kind === "norm")).toHaveLength(1)
  })

  it("goes by when something was said, not by when a reflection got to it", async () => {
    await a.say([{ type: "message", from: "pat", text: "I'm allergic to nuts", at: at(5) }], 5)
    const [nuts] = [await says(a, "and on crutches", 6)]
    await forget(b.friends, b.living, { about: PAT, askedBy: "pat", now: new Date(at(10)) })
    await pass(a, 12, "quick", ...["allergic to nuts", "avoids stairs"].map((text) => ({ op: "add", about: PAT, kind: "trait", text, evidence: nuts })))
    const learned = async (text: string) => (await a.living.getImpressions(PAT)).find((item) => item.text === text)!.id
    const over = [...(await says(a, "saw the doctor", 13)), ...(await says(a, "crutches are gone", 14))]
    await pass(a, 15, "quick", { op: "contradict", impression: await learned("allergic to nuts"), evidence: await says(a, "I ate a walnut cake", 15) }, { op: "end", impressions: [await learned("avoids stairs")], evidence: over })
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual([])
    await agree()
  })

  it("keeps something said again when another thing out of the same message is forgotten", async () => {
    await shared(thought("no deliveries", { id: "i-lift", kind: "norm", evidence: await says(a, "the lift is out, no deliveries", 1) }))
    const works = await says(a, "the lift works again", 9)
    await pass(a, 10, "quick", { op: "end", impressions: ["i-lift"], evidence: works }, { op: "add", about: PAT, kind: "trait", text: "relieved", evidence: works })
    const again = await says(b, "it broke again, no deliveries, I'm fed up", 60)
    await pass(b, 61, "quick", { op: "confirm", impression: "i-lift", evidence: again }, { op: "add", about: PAT, kind: "trait", text: "fed up", evidence: again })
    expect(sync(a, b)).toEqual([])
    for (const text of ["fed up", "relieved"]) {
      const learned = (await a.living.getImpressions(PAT)).find((item) => item.text === text)!
      expect(await forget(a.friends, a.living, { about: PAT, impression: learned.id, askedBy: "pat" })).toMatchObject({ ok: true, observations: 1 })
    }
    expect(sync(a, b)).toEqual([])
    expect((await b.living.getImpressions(PAT)).filter((item) => !item.validUntil).map((item) => item.text).sort()).toEqual(["likes early starts", "no deliveries"])
    await agree()
  })

  it("carries what is over or closed through what either copy's dream merged", async () => {
    const norm = (id: string) => thought(id, { id, kind: "norm", basis: "inferred" })
    const followUp = (id: string) => thought(id, { id, kind: "follow_up" })
    await shared(limit(), norm("n1"), norm("n2"), norm("n3"), norm("n4"), followUp("f1"), followUp("f2"), followUp("f3"), followUp("f4"), thought("moving in May", { id: "g1", kind: "works_on" }), followUp("g2"))
    const over = await says(a, "all back to normal", 9)
    // All of it was over, and let go, before the sync.
    await pass(b, 5, "deep", { op: "merge", impressions: ["n1", "n2"], text: "n1 and n2" }, { op: "merge", impressions: ["n3", "n4"], text: "n3 and n4" })
    await pass(a, 10, "quick", { op: "end", impressions: ["n1", "n2"], evidence: over })
    // Over as merged, then taken apart because the other copy forgot half of it.
    await pass(b, 11, "quick", { op: "end", impressions: ["n3"], evidence: await says(b, "back to normal here too", 11) })
    await drop(a, "n4")
    // Each dream had its own words for the two follow-ups, and one of them is closed.
    await pass(a, 12, "deep", { op: "merge", impressions: ["f1", "f2"], text: "call her on Sunday" })
    await pass(b, 12, "deep", { op: "merge", impressions: ["f1", "f2"], text: "phone her Sunday" }, { op: "merge", impressions: ["f3", "f4"], text: "f3 and f4" }, { op: "merge", impressions: ["g1", "g2"], text: "moving in May, ask how it goes" })
    await pass(a, 13, "quick", { op: "rule_out", impression: "f1", limit: "i-limit" }, { op: "rule_out", impression: "g2", limit: "i-limit" })
    await pass(b, 13, "quick", { op: "rule_out", impression: "f3", limit: "i-limit" })
    await drop(a, "f4")
    expect(sync(a, b)).toEqual([])
    const open = (await b.living.getImpressions(PAT)).filter((item) => !item.doneAt && !item.validUntil).map((item) => item.text).sort()
    // What they said about themselves isn't closed with the follow-up about it.
    expect(open).toEqual(["likes early starts", "moving in May, ask how it goes", "no calls after six"])
    await agree()
  })

  it("goes by what an older version's record rests on, as that doesn't say when it was said", () => {
    const older = (id: string, minutes: number, evidence: Impression["evidence"]) => ({ ...thought(id, { id, lastConfirmedAt: at(minutes), evidence }), saidAt: undefined })
    const left = joinImpressions([older("bare", 8, []), older("bare since", 12, []), older("reflected on since", 12, [{ room: ROOM, observationId: "o", at: at(3) }])], [{ id: "person:pat", forgotten: at(10) }])
    expect(left.impressions.map((item) => item.id)).toEqual(["bare since"])
    const over = { ...older("over", 5, [{ room: ROOM, observationId: "o", at: at(9) }]), validUntil: at(9) }
    expect(joinImpressions([over, { ...over, over: at(9) }]).impressions).toMatchObject([{ validUntil: at(9), over: at(9) }])
    // One it was before, confirmed by nothing newer.
    const was = older("over", 5, [])
    const { impressions } = joinImpressions(changedImpressions([was], [over], [], at(9), true))
    expect(joinImpressions([was, ...impressions]).impressions).toMatchObject([{ validUntil: at(9) }])
  })

  it("leaves a follow-up open when only part of what a dream made it of was closed", () => {
    const [one, two] = ["one", "two"].map((id) => thought(id, { id, kind: "follow_up" }))
    const merged = joinImpressions(changedImpressions([one, two], [{ ...one, text: "both" }], [], at(1), true))
    const lines = [...merged.impressions, ...merged.gone, { ...one, doneAt: at(2) }, { ...two, confirmations: 1, lastConfirmedAt: at(3) }]
    const first = joinImpressions(lines)
    expect(first.impressions.map((item) => [item.text, item.doneAt])).toEqual([["both", undefined], ["two", undefined]])
    expect(joinImpressions([...first.impressions, ...first.gone])).toEqual(first)
  })

  it("never gives one id to two", () => {
    const old = thought("x", { id: "i-1" })
    const named = joinImpressions([old, { ...old, text: "y", lastConfirmedAt: at(1) }]).impressions.find((item) => item.of)!
    const { impressions } = joinImpressions([named, { ...named, text: "z", lastConfirmedAt: at(2) }])
    expect(new Set(impressions.map((item) => item.id)).size).toBe(2)
  })

  it("lets go once of what both copies' dreams let go", () => {
    const line = (letGo: string, past: string[]) => ({ id: "i-1", letGo, versions: ["v3"], past })
    expect(joinImpressions([line(at(1), ["v1"]), line(at(2), ["v2"])]).gone).toEqual([line(at(2), ["v1", "v2"])])
  })

  it("lets a follow-up that was done go for good", async () => {
    await shared(thought("send the map", { id: "i-map", kind: "follow_up" }))
    await change(a, "i-map", { doneAt: at(1) })
    expect(await dream(a, 31 * DAY_MINUTES)).toMatchObject({ letGo: 1 })
    await change(b, "i-map", { confirmations: 1, lastConfirmedAt: at(9) })
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual(["likes early starts"])
  })

  it("keeps a limit set in new words when the other copy lifted the old one unseen", async () => {
    await shared(limit())
    await forget(b.friends, b.living, { about: PAT, impression: "i-limit", askedBy: "pat" })
    await correctImpression(a.friends, a.living, { about: PAT, text: "no calls at all in January", replaces: "i-limit", askedBy: "pat", now: new Date(at(5)) })
    expect(sync(a, b)).toEqual([])
    const [, kept] = await a.living.getImpressions(PAT)
    expect(kept).toMatchObject({ text: "no calls at all in January", of: "i-limit" })
    expect(kept.id).not.toBe("i-limit")
    await agree()
    // It is a limit like any other: changed again, it keeps its id, and lifted, it goes.
    await change(a, kept.id, { text: "no calls in January, texts are fine" })
    expect(sync(a, b)).toEqual([])
    expect((await b.living.getImpressions(PAT))[1]).toMatchObject({ id: kept.id, text: "no calls in January, texts are fine" })
    await drop(b, kept.id)
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts"])
  })

  it("takes up again what was forgotten, as something new", async () => {
    await shared(limit())
    await drop(a, "i-limit")
    await add(a, limit())
    await change(b, "i-limit", { confirmations: 1 })
    expect(sync(a, b)).toEqual([])
    expect(await b.thinks()).toEqual(["likes early starts", "no calls after six"])
    await agree()
  })

  it("keeps a corrected span, old words said again, and a changed mind about a secret, though the other copy confirmed what was", async () => {
    await shared(limit({ validUntil: at(1000), secret: true }))
    await change(a, "i-limit", { validUntil: at(90000) })
    await change(b, "i-limit", { confirmations: 1, lastConfirmedAt: at(9) })
    expect(sync(a, b)).toEqual([])
    expect((await a.living.getImpressions(PAT))[1]).toMatchObject({ validUntil: at(90000) })
    await change(a, "i-limit", { text: "no calls after seven" })
    expect(sync(a, b)).toEqual([])
    await change(a, "i-limit", { text: "no calls after six", secret: false })
    await change(b, "i-limit", { confirmations: 3, lastConfirmedAt: at(19) })
    expect(sync(a, b)).toEqual([])
    expect((await b.living.getImpressions(PAT)).slice(1)).toMatchObject([{ id: "i-limit", text: "no calls after six", secret: false }])
    await agree()
  })

  it("sets both apart when each copy changed one that was already set apart", async () => {
    await shared(limit())
    await change(a, "i-limit", { text: "none on Sundays", lastConfirmedAt: at(1) })
    await change(b, "i-limit", { text: "none on Mondays", lastConfirmedAt: at(2) })
    expect(sync(a, b)).toEqual([])
    const apart = (await a.living.getImpressions(PAT)).find((item) => item.of)!
    await change(a, apart.id, { text: "none on Saturdays", lastConfirmedAt: at(3) })
    await change(b, apart.id, { text: "none on Fridays", lastConfirmedAt: at(4) })
    expect(sync(a, b)).toEqual([])
    const limits = (await b.living.getImpressions(PAT)).slice(1)
    expect(limits.map((item) => item.text).sort()).toEqual(["none on Fridays", "none on Mondays", "none on Saturdays"])
    expect(new Set(limits.map((item) => item.id)).size).toBe(3)
    await agree()
    // A copy that never saw them set apart still has one under the first id.
    const { of: _of, ...before } = apart
    expect(joinImpressions([apart, { ...before, id: "i-limit", confirmations: 4 }]).impressions).toMatchObject([{ id: apart.id, of: "i-limit", confirmations: 4 }])
  })

  it("forgets where someone was with where they are", async () => {
    const share = (copy: Copy, place: string, minutes: number) => copy.say([{ type: "message", from: "pat", text: `[shared location: ${place} ±3m]`, at: at(minutes) }], minutes)
    await share(a, "53.35,-6.26", 1)
    expect(sync(a, b)).toEqual([])
    await share(a, "53.27,-9.05", 2)
    const now = (await a.living.getImpressions(PAT)).find((item) => item.source === "shared_location")!
    await drop(a, now.id)
    await add(b, thought("likes maps"))
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toEqual(["likes early starts", "likes maps"])
    await share(b, "51.90,-8.47", 3)
    expect(sync(a, b)).toEqual([])
    expect(await a.thinks()).toContain("shared location 51.9,-8.47")
  })

  it("forgets everything about someone, also what the other copy had heard by then, but not what they say after", async () => {
    await a.friends.put("vera", { ...(person as object), id: "vera", name: "Vera" } as never)
    await shared(thought("Vera's cousin", { id: "i-cousin", about: { person: "vera" }, kind: "relation", with: "pat" }))
    await b.say([{ type: "message", from: "pat", text: "only b heard this", at: at(3) }, { type: "message", from: "vera", text: "so did I", at: at(4) }], 4)
    const heard = (await b.living.getRoom(ROOM))!.observations
    const cites = (n: number) => [{ room: ROOM, observationId: heard[n].id, at: heard[n].at, quote: heard[n].text }]
    await add(b,
      thought("b thought this", { evidence: cites(1) }),
      thought("don't tell Pat about the cake", { kind: "limit", saidBy: "vera", evidence: cites(2) }),
      thought("guessed then", { basis: "inferred", evidence: [{ room: ROOM, observationId: "later", at: at(30) }] }),
      thought("vegan", { saidAt: at(30), evidence: [...cites(1), { room: ROOM, observationId: "again", at: at(30) }] }))
    await b.living.updateImpressions({ person: "vera" }, (list) => [...list, thought("climbs with Pat", { about: { person: "vera" }, evidence: cites(1) })])
    await b.living.updateRhythm("pat", (rhythm) => restate(rhythm, "pat", "Europe/Dublin", new Date(at(5))))

    const later = new Date(at(20))
    expect(await forget(a.friends, a.living, { about: PAT, askedBy: "pat", now: later })).toMatchObject({ ok: true })
    await b.say([{ type: "message", from: "pat", text: "hello again", at: at(30) }], 30)
    expect(sync(a, b)).toEqual([])
    expect(await a.said()).toEqual(["so did I", "hello again"])
    expect(await a.living.getImpressions(PAT)).toMatchObject([{ text: "don't tell Pat about the cake", evidence: [{ quote: "so did I" }] }, { text: "vegan", evidence: [{ observationId: "again" }] }])
    expect(await a.living.getImpressions({ person: "vera" })).toMatchObject([{ text: "climbs with Pat", evidence: [] }])
    expect((await a.living.getRhythm("pat"))?.timeZone).toBeUndefined()
    await agree()
    // Forgotten again by the agent, the limits go too.
    expect(await forget(a.friends, a.living, { about: PAT, askedBy: "agent", now: new Date(at(40)) })).toMatchObject({ ok: true })
    expect(await a.living.getImpressions(PAT)).toEqual([])
    expect(sync(a, b)).toEqual([])
    await agree()
  })

  it("forgets everything about a room the other copy heard more in", async () => {
    await add(a, thought("met at the hikes", { id: "i-met", evidence: [{ room: ROOM, observationId: "x", at: at(1) }] }))
    expect(sync(a, b)).toEqual([])
    await b.say([{ type: "message", from: "pat", text: "only b heard this", at: at(3) }], 3)
    await forget(a.friends, a.living, { about: { room: ROOM }, now: new Date(at(10)) })
    expect(sync(a, b)).toEqual([])
    expect(await b.said()).toEqual([])
    expect((await b.living.getImpressions(PAT)).find((item) => item.id === "i-met")).toMatchObject({ evidence: [] })
    await agree()
  })

  it("forgets a message that had already left a full log", async () => {
    const heard = (await a.living.getRoom(ROOM))!.observations[0]
    await shared(thought("plans Sundays", { id: "i-sundays", evidence: [{ room: ROOM, observationId: heard.id, at: heard.at }, { room: "group:unknown", observationId: "x", at: at(0) }] }))
    await a.say(Array.from({ length: 500 }, (_, n): ObserveEvent => ({ type: "message", from: "pat", text: `m${n}`, at: at(1 + n) })))
    expect(await a.said()).not.toContain("who's in on Sunday?")
    await forget(a.friends, a.living, { about: PAT, impression: "i-sundays" })
    await a.living.noteForgotten({ room: ROOM, observations: [heard.id] })
    await a.living.updateRoom(ROOM, (room) => ({ ...room!, observations: room!.observations.slice(-5) }))
    await b.say([{ type: "message", from: "pat", text: "b too", at: at(600) }], 600)
    expect(sync(a, b)).toEqual([])
    const said = await b.said()
    expect(said).not.toContain("who's in on Sunday?")
    expect(said).toContain("b too")
  })

  it("reads something new when the last thing it read was forgotten since", async () => {
    await a.say([{ type: "message", from: "pat", text: "bye", at: at(60) }], 60)
    await reflect(a.friends, a.living, { room: ROOM, now: new Date(at(61)) }, async () => "[]")
    await a.living.updateRoom(ROOM, (room) => ({ ...room!, observations: room!.observations.slice(0, -1) }))
    expect(await a.say([{ type: "message", from: "pat", text: "one from before", at: at(50) }], 62)).toMatchObject({ unreflected: 1 })
  })

  it("owes what one copy heard late, whatever another wrote before that without having heard it (#1066)", async () => {
    const owed = async () => {
      const picture = await perceive(a.friends, a.living, { room: ROOM, now: new Date(at(90)) })
      return picture.ok && picture.now.owed.map((o) => o.quote)
    }
    const asked: ObserveEvent = { type: "message", from: "pat", text: "is the bridge open?", to: ["agent"], messageId: "m-1", at: at(62) }
    await b.say([{ type: "message", from: "pat", text: "hello again", at: at(63) }], 63)
    await a.say([{ type: "message", from: "agent", text: "morning all", at: at(65) }], 65)
    await b.say([asked], 70)
    expect(sync(a, b)).toEqual([])
    expect(await owed()).toEqual(["is the bridge open?"])
    await a.say([{ type: "message", from: "agent", text: "it is", at: at(75) }], 75)
    expect(await owed()).toEqual([])
  })

  it("doesn't owe what one copy heard in time and answered, when the other heard it late (#1066)", async () => {
    const asked: ObserveEvent = { type: "message", from: "pat", text: "is the bridge open?", to: ["agent"], messageId: "m-1", at: at(62) }
    await a.say([asked], 62)
    await a.say([{ type: "message", from: "agent", text: "it is", at: at(64) }], 64)
    await b.say([{ type: "message", from: "pat", text: "hello again", at: at(66) }], 66)
    // The other's harness gives it a slightly earlier time.
    await b.say([{ ...asked, at: at(61) }], 70)
    expect(sync(a, b)).toEqual([])
    const picture = await perceive(a.friends, a.living, { room: ROOM, now: new Date(at(90)) })
    expect(picture.ok && picture.now.owed).toEqual([])
  })

  it("keeps what either copy says a reply had read (#1081)", () => {
    const head = { room: ROOM, kind: "group" as const, createdAt: at(0) }
    const asked = (id: string, minutes: number) => ({ id: `o-${id}`, type: "message" as const, from: "pat", at: at(minutes), to: ["agent"], messageId: id, text: id })
    const reply = { id: "o-r1", type: "message" as const, from: "agent", at: at(3), messageId: "r1", text: "both noted" }
    const joined = (...reads: (string[] | undefined)[]) => {
      const lines: RoomLine[] = [head, asked("m1", 0), asked("m2", 1), asked("m3", 2), ...reads.map((read) => (read ? { ...reply, read } : reply))]
      return [lines, [...lines].reverse()].map((all) => joinRoom(all)!.room.observations.find((o) => o.id === "o-r1")!.read)
    }
    expect(joined(undefined, ["m1", "m2"])).toEqual([["m1", "m2"], ["m1", "m2"]])
    expect(joined(["m2"], ["m1", "m2"])).toEqual([["m1", "m2"], ["m1", "m2"]])
    expect(joined(undefined, undefined)).toEqual([undefined, undefined])
  })

  it("reads what the other copy heard before the last thing this one read", async () => {
    const think = async () => "[]"
    await b.say([{ type: "message", from: "pat", text: "don't tell Vera", at: at(5) }], 5)
    await a.say([{ type: "message", from: "pat", text: "see you", at: at(10) }], 10)
    expect(await reflect(a.friends, a.living, { room: ROOM, now: new Date(at(11)) }, think)).toMatchObject({ status: "reflected", unreflected: 0 })
    expect(sync(a, b)).toEqual([])
    const brief = await reflect(b.friends, b.living, { room: ROOM, now: new Date(at(20)) })
    expect(brief).toMatchObject({ status: "needs_thought" })
    const { prompt } = brief as { prompt: string }
    expect(prompt).toContain("don't tell Vera")
    expect(prompt).not.toContain("see you")
    // More arrives from the other copy between the brief and its answer, and waits for the next.
    await a.say([{ type: "message", from: "pat", text: "one more thing", at: at(4) }], 4)
    expect(sync(a, b)).toEqual([])
    expect(await reflect(b.friends, b.living, { room: ROOM, proposals: [], now: new Date(at(21)) })).toMatchObject({ status: "reflected", unreflected: 1 })
    expect(sync(a, b)).toEqual([])
    const next = await reflect(a.friends, a.living, { room: ROOM, now: new Date(at(22)) })
    expect((next as { prompt: string }).prompt).toContain("one more thing")
    expect((next as { prompt: string }).prompt).not.toContain("don't tell Vera")
    expect(await reflect(a.friends, a.living, { room: ROOM, proposals: [], now: new Date(at(22)) })).toMatchObject({ unreflected: 0 })
    expect(sync(a, b)).toEqual([])
    expect(await reflect(b.friends, b.living, { room: ROOM }, think)).toMatchObject({ status: "nothing_new" })
    await agree()
  })

  const QUIET = "No calls after six."
  const learns = (copy: Copy, minutes: number, observationId: string) =>
    reflect(copy.friends, copy.living, { room: ROOM, now: new Date(at(minutes)), proposals: [{ op: "add", about: PAT, kind: "limit", text: QUIET, evidence: [{ room: ROOM, observationId }], secret: false }] })
  const limits = async (copy: Copy) => (await copy.living.getImpressions(PAT)).filter((item) => item.kind === "limit")

  it("makes one limit of what both learned from one message, so lifting it lifts it on both", async () => {
    for (const copy of [a, b]) {
      await copy.say([{ type: "message", from: "pat", text: QUIET, messageId: "m1", at: at(1) }], 1)
      await learns(copy, copy === a ? 2 : 3, (await copy.living.getRoom(ROOM))!.observations[1].id)
    }
    const [learned] = await limits(a)
    expect(await forget(a.friends, a.living, { about: PAT, impression: learned.id, askedBy: "pat" })).toMatchObject({ ok: true })
    expect(sync(a, b)).toEqual([])
    expect(await limits(b)).toEqual([])
    await agree()
  })

  it("lifts or replaces every copy of a limit that was said twice", async () => {
    for (const lift of [true, false]) {
      for (const [copy, minutes] of [[a, 1], [b, 2]] as const) {
        const messageId = `${lift} ${minutes}`
        await copy.say([{ type: "message", from: "pat", text: QUIET, messageId, at: at(minutes) }], minutes)
        await learns(copy, 5, (await copy.living.getRoom(ROOM))!.observations.find((o) => o.messageId === messageId)!.id)
      }
      expect(sync(a, b)).toEqual([])
      const [first, ...others] = await limits(a)
      expect(others).toHaveLength(1)
      if (lift) await forget(a.friends, a.living, { about: PAT, impression: first.id, askedBy: "pat" })
      else await correctImpression(a.friends, a.living, { about: PAT, text: "No calls after seven.", replaces: first.id, askedBy: "pat" })
      expect(sync(a, b)).toEqual([])
      expect((await limits(b)).map((item) => item.text)).toEqual(lift ? [] : ["No calls after seven."])
    }
  })

  it("keeps what is heard and learned after someone was forgotten, though it was sent or said before", async () => {
    await a.friends.put("vera", { ...(person as object), id: "vera", name: "Vera" } as never)
    await a.say([{ type: "message", from: "vera", text: "Don't tell Pat about the party.", at: at(1) }], 1)
    await forget(a.friends, a.living, { about: PAT, now: new Date(at(10)) })
    await a.say([{ type: "message", from: "pat", text: "Never call me after six.", at: at(9) }], 11)
    expect(sync(a, b)).toEqual([])
    const seen = (await a.living.getRoom(ROOM))!.observations
    expect(seen.map((o) => o.text)).toEqual(["Don't tell Pat about the party.", "Never call me after six."])
    const proposals = seen.map((o) => ({ op: "add", about: PAT, kind: "limit", text: o.text, evidence: [{ room: ROOM, observationId: o.id }], secret: true }))
    expect(await reflect(a.friends, a.living, { room: ROOM, proposals, now: new Date(at(12)) })).toMatchObject({ applied: { added: 2 } })
    expect(sync(a, b)).toEqual([])
    expect((await limits(b)).map((item) => item.text)).toEqual(["Don't tell Pat about the party", "Never call me after six"])
    // One copy only confirmed it, not knowing: joined, it is still known to come after.
    const [known] = await limits(b)
    const { since: _since, ...unknowing } = known
    expect(joinImpressions([known, { ...unknowing, confirmations: 3 }], [{ id: "person:pat", forgotten: at(10) }]).impressions).toMatchObject([{ since: at(10), confirmations: 3 }])
    await agree()
    await forget(b.friends, b.living, { about: PAT, askedBy: "pat", now: new Date(at(20)) })
    expect(sync(a, b)).toEqual([])
    expect((await limits(a)).map((item) => item.saidBy)).toEqual(["vera"])
  })

  it("keeps what two dreams merged each their own way, but not a dream's words for what was forgotten", async () => {
    await shared(thought("x", { id: "i-x" }), thought("y", { id: "i-y" }), thought("getting divorced", { id: "i-divorce" }), thought("a hard month", { id: "i-month" }))
    const merge = (copy: Copy, impressions: string[], text?: string) => reflect(copy.friends, copy.living, { depth: "deep", proposals: [{ op: "merge", impressions, text }], now: new Date(at(3)) })
    await merge(a, ["i-x", "i-y"])
    await merge(b, ["i-y", "i-x"], "x")
    await merge(b, ["i-month", "i-divorce"], "getting divorced, a hard month")
    await drop(a, "i-month")
    expect(sync(a, b)).toEqual([])
    const left = await a.thinks()
    expect(left).toContain("x")
    expect(left).not.toContain("getting divorced, a hard month")
    await agree()
  })

  it("keeps a follow-up ruled out when its limit was reworded here and lifted there", async () => {
    await shared(limit(), thought("call on Sunday", { id: "i-call", kind: "follow_up", doneAt: at(1), ruledOutBy: "i-limit" }))
    await drop(a, "i-limit")
    await change(b, "i-limit", { text: "no calls at all" })
    expect(sync(a, b)).toEqual([])
    expect(await dream(a, 5)).toMatchObject({ letGo: 0 })
    expect((await a.living.getImpressions(PAT)).map((item) => item.id)).toContain("i-call")
  })

  it("knows how far each copy read, when both read on by themselves", async () => {
    const think = async () => "[]"
    await a.say([{ type: "message", from: "pat", text: "a says", at: at(5) }], 5)
    await b.say([{ type: "message", from: "pat", text: "b says", at: at(6) }], 6)
    await reflect(a.friends, a.living, { room: ROOM }, think)
    // One only renamed the room, then both read.
    await b.living.updateRoom(ROOM, (room) => ({ ...room!, name: "Walks" }))
    expect(sync(a, b)).toEqual([])
    expect(await a.living.getRoom(ROOM)).toMatchObject({ read: { [(await a.living.getRoom(ROOM))!.observations[1].by!]: at(5) } })
    await a.say([{ type: "message", from: "pat", text: "a again", at: at(7) }], 7)
    await b.say([{ type: "message", from: "pat", text: "b again", at: at(8) }], 8)
    for (const copy of [a, b]) expect(await reflect(copy.friends, copy.living, { room: ROOM }, think)).toMatchObject({ unreflected: 0 })
    expect(sync(a, b)).toEqual([])
    expect(await reflect(a.friends, a.living, { room: ROOM }, think)).toMatchObject({ status: "nothing_new" })
    await agree()
  })

  it("keeps the dream rhythm someone chose, not the other copy's default", async () => {
    await reflect(b.friends, b.living, { every: "off" })
    await dream(a, 5)
    expect(sync(a, b)).toEqual([])
    expect(await a.living.getState()).toEqual({ dreamEveryHours: 0, lastDreamAt: at(5) })
    // Chosen last, though it was this copy's rhythm already.
    await reflect(b.friends, b.living, { every: "6h" })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await reflect(a.friends, a.living, { every: "off" })
    expect(sync(a, b)).toEqual([])
    expect(await b.living.getState()).toMatchObject({ dreamEveryHours: 0 })
  })
})

describe("someone's time zone", () => {
  const zoneFile = (copy: Copy) => copy.file("_rhythms", "pat.json")
  /** What Ouro does with it: reads it as JSON, changes the zone and writes it back a value a line. */
  const harnessSets = (copy: Copy, timeZone: string, minutes: number, more = {}) => {
    const found = existsSync(zoneFile(copy)) ? (JSON.parse(readFileSync(zoneFile(copy), "utf8")) as object) : { schemaVersion: 1, friendId: "pat" }
    const next = { ...found, timeZone, timeZoneBasis: "stated", timeZoneSource: "person", updatedAt: at(minutes).replace(".000", ""), ...more }
    writeFileSync(zoneFile(copy), JSON.stringify(Object.fromEntries(Object.entries(next).sort(([x], [y]) => (x < y ? -1 : 1))), null, 2) + "\n")
  }
  const zoneOf = async (copy: Copy) => (await copy.living.getRhythm("pat"))?.timeZone

  it("is the one stated last when each copy got another, and is still JSON before anyone tidies it", async () => {
    await a.living.updateRhythm("pat", (rhythm) => restate(rhythm, "pat", "Europe/Dublin", new Date(at(1))))
    expect(sync(a, b)).toEqual([])
    await a.living.updateRhythm("pat", (rhythm) => restate(rhythm, "pat", "Asia/Tokyo", new Date(at(5))))
    harnessSets(b, "Europe/Paris", 4)
    expect(sync(a, b)).toEqual([])
    for (const copy of [a, b]) expect(["Asia/Tokyo", "Europe/Paris"]).toContain(JSON.parse(readFileSync(zoneFile(copy), "utf8")).timeZone)
    expect(await zoneOf(a)).toBe("Asia/Tokyo")
    expect(await zoneOf(b)).toBe("Asia/Tokyo")
    expect(JSON.parse(readFileSync(zoneFile(a), "utf8"))).toEqual({ friendId: "pat", schemaVersion: 1, timeZone: "Asia/Tokyo", timeZoneBasis: "stated", timeZoneSource: "person", updatedAt: at(5), zEnd: true })
    harnessSets(a, "Asia/Seoul", 8, { note: "kept" })
    harnessSets(b, "Asia/Manila", 9)
    expect(sync(a, b)).toEqual([])
    expect(await zoneOf(a)).toBe("Asia/Manila")
    expect(await zoneOf(b)).toBe("Asia/Manila")
    expect(JSON.parse(readFileSync(zoneFile(a), "utf8"))).toMatchObject({ note: "kept" })
    await agree()
  })

  it("is found when a harness wrote it anew on both, however git leaves that", async () => {
    harnessSets(a, "Europe/Dublin", 1)
    harnessSets(b, "Asia/Tokyo", 2)
    expect(sync(a, b)).toEqual([])
    expect(["Europe/Dublin", "Asia/Tokyo"]).toContain(await zoneOf(a))
    await agree()
    expect(JSON.parse(readFileSync(zoneFile(a), "utf8"))).toMatchObject({ zEnd: true })
  })

  it("is forgotten though the other copy set it before then, and starts again after", async () => {
    await a.living.updateRhythm("pat", (rhythm) => restate(rhythm, "pat", "Europe/Dublin", new Date(at(1))))
    expect(sync(a, b)).toEqual([])
    await a.living.deleteRhythm("pat")
    harnessSets(b, "Asia/Tokyo", 5)
    expect(sync(a, b)).toEqual([])
    expect(await zoneOf(a)).toBeUndefined()
    expect(JSON.parse(readFileSync(zoneFile(a), "utf8"))).toEqual({ friendId: "pat", schemaVersion: 1, zEnd: true })
    await agree()
    await b.living.updateRhythm("pat", (rhythm) => restate(rhythm, "pat", "Asia/Tokyo", new Date(at(9))))
    expect(sync(a, b)).toEqual([])
    expect(await zoneOf(a)).toBe("Asia/Tokyo")
  })

  it("is guessed on each copy without a conflict", async () => {
    await a.say(Array.from({ length: 60 }, (_, n): ObserveEvent => ({ type: "message", from: "pat", text: "x", at: at(Math.floor(n / 6) * DAY_MINUTES + (n % 6) * 60) })))
    expect(sync(a, b)).toEqual([])
    const guess = await zoneOf(a)
    expect(guess).toMatch(/^Etc/)
    await a.say(Array.from({ length: 6 }, (_, n): ObserveEvent => ({ type: "message", from: "pat", text: "y", at: at(11 * DAY_MINUTES + 360 + n * 60) })))
    await b.say(Array.from({ length: 6 }, (_, n): ObserveEvent => ({ type: "message", from: "pat", text: "z", at: at(11 * DAY_MINUTES - 60 - n * 60) })))
    expect(await zoneOf(a)).not.toBe(await zoneOf(b))
    expect(sync(a, b)).toEqual([])
    await agree()
  })
})

describe("files an older version wrote", () => {
  const seen = (id: string, text: string, minutes: number): Observation => ({ id, at: at(minutes), type: "message", from: "pat", text })
  /** What 0.1.0-alpha.58 kept, one JSON value to a file. */
  function older(copy: Copy, observations: Observation[], impressions: Impression[], messages: number) {
    const save = (dir: string, name: string, value: unknown) => {
      mkdirSync(copy.file(dir), { recursive: true })
      writeFileSync(copy.file(dir, name), JSON.stringify(value, null, 2) + "\n")
    }
    save("_rooms", `${shortHash(ROOM, 32)}.json`, { id: ROOM, kind: "group", name: "Hikes", observations, seq: observations.length, createdAt: at(0), updatedAt: at(messages) })
    save("_impressions", `${PATS}.json`, impressions)
    save("_living", "state.json", { dreamEveryHours: 6, lastDreamAt: at(messages) })
    const utcHourCounts = new Array(24).fill(0)
    utcHourCounts[16] = messages
    save("_rhythms", "pat.json", { schemaVersion: 1, friendId: "pat", timeZone: "Europe/Dublin", timeZoneBasis: "stated", timeZoneSource: "person", quietHours: { start: 1 }, utcHourCounts, messages, activeDays: 1, lastDay: 20807, lastSeenAt: at(messages), updatedAt: at(messages) })
  }
  const PATS = shortHash("person:pat", 32)
  const first = [seen("o1", "one", 1)]
  const early = thought("likes early starts", { id: "i-early" })
  let c: Copy
  let d: Copy
  beforeEach(() => {
    c = new Copy("c")
    older(c, first, [early], 1)
    c.commit()
    d = new Copy("d", c)
  })

  it("moves them over, and joins two copies that had already gone their own way", async () => {
    older(c, [...first, seen("o2", "from c", 2)], [early, thought("c thinks", { id: "i-c" })], 2)
    older(d, [...first, seen("o2", "from d", 3), seen("o3", "also d", 4)], [early, thought("d thinks", { id: "i-d" })], 3)
    for (const copy of [c, d]) {
      copy.open()
      await Promise.all([copy.living.listRooms(), copy.living.listImpressions(), copy.living.getState(), copy.living.getRhythm("pat")])
      expect(existsSync(copy.file("_living", "state.json"))).toBe(false)
    }
    expect(sync(c, d)).toEqual([])
    const [room] = await d.living.listRooms()
    expect(room.observations.map((o) => o.text)).toEqual(["one", "from c", "from d", "also d"])
    expect(room.observations[2].id).toMatch(/^o2-/)
    expect((await c.living.listImpressions()).map((item) => item.text).sort()).toEqual(["c thinks", "d thinks", "likes early starts"])
    expect(await c.living.getRhythm("pat")).toMatchObject({ timeZone: "Europe/Dublin", messages: 3, activeDays: 1, lastSeenAt: at(3) })
    expect(JSON.parse(readFileSync(c.file("_rhythms", "pat.json"), "utf8"))).toEqual({ schemaVersion: 1, friendId: "pat", timeZone: "Europe/Dublin", timeZoneBasis: "stated", timeZoneSource: "person", updatedAt: at(3), zEnd: true })
    expect(await d.living.getState()).toEqual({ dreamEveryHours: 6, lastDreamAt: at(3) })
  })

  it("settles by itself once a copy still on the older version updates", async () => {
    c.open()
    await c.living.listImpressions()
    older(d, first, [early, thought("d thinks", { id: "i-d" })], 1)
    expect(sync(c, d)).toEqual([`friends/_impressions/${PATS}.json`])
    d.open()
    await d.living.listImpressions()
    expect(sync(c, d)).toEqual([])
    expect((await c.living.listImpressions()).map((item) => item.text)).toEqual(["likes early starts", "d thinks"])
  })

  it("tells a forgotten message from another that had its number, and what cites it", async () => {
    const cites = (id: string, text: string, minutes: number) => thought(text, { id, evidence: [{ room: ROOM, observationId: "o2", at: at(minutes), quote: text }] })
    older(c, [...first, seen("o2", "from c", 2), { ...seen("o3", "c again", 5), replyTo: "o2" }, { ...seen("m9", "named", 6), replyTo: "elsewhere" }], [early, cites("i-c", "from c", 2)], 2)
    older(d, [...first, seen("o2", "from d", 3)], [early, cites("i-d", "from d", 3)], 3)
    // The first thing each hears moves everything over.
    writeFileSync(c.file("_impressions", "broken.json"), "{")
    for (const copy of [c, d]) await observe(copy.open().friends, copy.living, { room: { id: "dm:new" }, events: [{ type: "rest", from: "agent" }], now: T0 })
    await expect(c.living.listImpressions()).rejects.toThrow("could not read")
    rmSync(c.file("_impressions", "broken.json"))
    await d.friends.put("pat", person)
    expect(sync(c, d)).toEqual([])
    expect(await forget(d.friends, d.living, { about: PAT, impression: "i-d" })).toMatchObject({ observations: 1 })
    expect(sync(c, d)).toEqual([])
    const room = (await c.living.getRoom(ROOM))!
    expect(room.observations.map((o) => o.text)).toEqual(["one", "from c", "c again", "named"])
    expect(room.observations[2].replyTo).toBe(room.observations[1].id)
    expect(room.observations[3].replyTo).toBe("elsewhere")
    // Older evidence that arrives later finds what it cites by when it was said, and else says no more than it must.
    const arrives = async (evidence: Impression["evidence"][number]) => {
      const file = `_impressions/${PATS}`
      writeFileSync(c.file(`${file}.json`), JSON.stringify([thought("late", { id: `i-${evidence.observationId}-${evidence.at}`, evidence: [evidence] })]))
      return (await c.living.listImpressions()).find((item) => item.id === `i-${evidence.observationId}-${evidence.at}`)!.evidence.map((e) => e.observationId)
    }
    expect(await arrives({ room: ROOM, observationId: "o2", at: at(2) })).toEqual([room.observations[1].id])
    expect(await arrives({ room: ROOM, observationId: "o2", at: at(77) })).toEqual([])
    expect(await arrives({ room: ROOM, observationId: "o3", at: at(78) })).toEqual([room.observations[2].id])
    expect(await arrives({ room: ROOM, observationId: "o8", at: at(79) })).toEqual(["o8"])
    expect(await arrives({ room: "nowhere", observationId: "o1", at: at(80) })).toEqual(["o1"])
  })

  it("reads a zone a harness wrote, with or without counts beside it", async () => {
    mkdirSync(a.file("_rhythms"), { recursive: true })
    writeFileSync(a.file("_rhythms", "juno.json"), JSON.stringify({ schemaVersion: 1, friendId: "juno", timeZone: "Asia/Tokyo", updatedAt: at(1) }))
    expect(await a.living.getRhythm("juno")).toMatchObject({ timeZone: "Asia/Tokyo", messages: 0, updatedAt: at(1) })
    writeFileSync(a.file("_rhythms", "kit.json"), JSON.stringify({ friendId: "kit", utcHourCounts: "?" }))
    expect(await a.living.getRhythm("kit")).toMatchObject({ messages: 0, activeDays: 0 } satisfies Partial<PersonRhythm>)
    // Nothing dates this one, and a harness that changes it leaves it so.
    writeFileSync(a.file("_rhythms", "lou.json"), JSON.stringify({ friendId: "lou", timeZone: "Asia/Tokyo" }))
    expect(await a.living.getRhythm("lou")).toMatchObject({ timeZone: "Asia/Tokyo", updatedAt: "" })
    await a.living.updateRhythm("lou", (rhythm) => ({ ...rhythm!, timeZone: "Asia/Seoul" }))
    expect(await a.living.getRhythm("lou")).toMatchObject({ timeZone: "Asia/Seoul" })
    writeFileSync(a.file("_living", "state.json"), JSON.stringify({ dreamEveryHours: 3 }))
    expect(await a.living.getState()).toEqual({ dreamEveryHours: 3 })
  })
})

describe("the files themselves", () => {
  it("reads lines that a checkout gave Windows endings", async () => {
    const [name] = readdirSync(a.file("_impressions"))
    const file = a.file("_impressions", name)
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n/g, "\r\n"))
    expect(await a.thinks()).toEqual(["likes early starts"])
  })

  it("doesn't undo a change another store on the same folder makes while it tidies", async () => {
    await add(a, thought("no calls", { id: "i-limit", kind: "limit" }))
    const [name] = readdirSync(a.file("_impressions"))
    const file = a.file("_impressions", name)
    const lines = parseLines<Impression>(readFileSync(file, "utf8"))
    writeFileSync(file, renderLines([...lines, { ...lines[0], confirmations: 2 }]))
    const other = new FileLivingStore(a.friendsDir)
    await Promise.all([other.getImpressions(PAT), drop(a, "i-limit")])
    expect(await a.thinks()).toEqual(["likes early starts"])
  })

  it("lets another process's change stand when it lands while a read tidies", async () => {
    const [name] = readdirSync(a.file("_impressions"))
    const file = a.file("_impressions", name)
    const lines = parseLines<Impression>(readFileSync(file, "utf8"))
    writeFileSync(file, renderLines([...lines, { ...lines[0], confirmations: 2 }]))
    const store = a.living as unknown as { text(file: string): Promise<string | null> }
    const text = store.text.bind(store)
    let reads = 0
    store.text = async (which) => {
      if (which === file && ++reads === 2) writeFileSync(file, renderLines([lines[0], thought("landed meanwhile")]))
      return text(which)
    }
    await a.living.getImpressions(PAT)
    expect(await a.thinks()).toEqual(["landed meanwhile", "likes early starts"])
  })

  it("says which file it can't read", async () => {
    mkdirSync(a.file("_living", "state.jsonl"), { recursive: true })
    await expect(a.living.getState()).rejects.toThrow("EISDIR")
    writeFileSync(a.file("_rooms", "empty.jsonl"), renderLines([]))
    expect(await a.living.listRooms()).toHaveLength(1)
  })

  it("keeps a limit's secrecy to what every copy, with all of it in view, agrees on", () => {
    const cited = (...ids: string[]) => ids.map((id, n) => ({ room: ROOM, observationId: id, at: at(n) }))
    const limit = (more: Partial<Impression>) => thought("z", { id: "i", kind: "limit", secret: false, ...more })
    const secrecy = (...lines: Impression[]) => joinImpressions(lines).impressions.map((item) => item.secret)
    expect(secrecy(limit({ evidence: cited("x") }), limit({ evidence: cited("x", "y") }))).toEqual([false])
    expect(secrecy(limit({ evidence: cited("x") }), limit({ evidence: cited("y") }))).toEqual([undefined])
    expect(secrecy(limit({}), limit({ secret: true, confirmations: 1 }))).toEqual([true])
  })

  it("asks git to keep both sides' lines, once, beside what the bundle already asks", () => {
    const file = a.file(".gitattributes")
    const asked = readFileSync(file, "utf8")
    expect(asked.split("\n")).toContain("_impressions/*.jsonl text eol=lf merge=union")
    a.open()
    expect(readFileSync(file, "utf8")).toBe(asked)
    writeFileSync(file, "*.png binary")
    a.open()
    expect(readFileSync(file, "utf8")).toBe(`*.png binary\n${asked}`)
  })

  it("stays one JSON array, so a harness can read it without knowing any of this", async () => {
    await add(a, thought("here"))
    await add(b, thought("there"))
    expect(sync(a, b)).toEqual([])
    const [name] = readdirSync(a.file("_impressions"))
    expect(JSON.parse(readFileSync(a.file("_impressions", name), "utf8")).filter((item: Impression) => item.kind).map((item: Impression) => item.text)).toEqual(["likes early starts", "here", "there"])
  })

  it("picks the same version on both copies when nothing dates them", () => {
    const same = <T,>(read: (lines: T[]) => unknown, lines: T[]) => {
      expect(read([...lines].reverse())).toEqual(read(lines))
      return read(lines)
    }
    const head = (name: string, more = {}) => ({ room: ROOM, kind: "group" as const, name, createdAt: at(0), ...more })
    const heard = (text: string): Observation => ({ id: "m1", at: at(1), type: "message", from: "pat", text })
    const room = (lines: RoomLine[]) => joinRoom(lines)!.room
    expect(same<RoomLine>(room, [head("A"), head("B"), heard("a"), heard("b")])).toMatchObject({ name: "A", observations: [{ text: "a" }] })
    expect(same<RoomLine>(room, [head("A", { timeZone: "Asia/Tokyo" }), head("B", { timeZone: "Europe/Dublin", timeZoneAt: at(1) })])).toMatchObject({ timeZone: "Europe/Dublin" })
    const count = (since: string, messages: number) => ({ copy: "c", since, utcHourCounts: new Array(24).fill(0), messages, activeDays: 1 })
    expect(same<RhythmLine>((lines) => joinRhythm(lines).counts, [count(at(1), 9), count(at(2), 2)])).toMatchObject([{ since: at(2), messages: 2 }])
    const zone = (timeZone: string, setAt: string, more: object) => ({ timeZone, setAt, ...more }) as RhythmLine
    const zones = [zone("Asia/Tokyo", at(9), { timeZoneSource: "activity" }), zone("Asia/Seoul", at(8), { timeZoneSource: "agent" }), zone("Europe/Dublin", at(1), { timeZoneBasis: "stated" }), zone("Europe/Paris", at(1), { timeZoneBasis: "stated" })]
    expect(same<RhythmLine>((lines) => joinRhythm(lines).zone?.timeZone, zones)).toBe("Europe/Dublin")
    expect(same<RhythmLine>((lines) => joinRhythm(lines).zone?.timeZone, zones.slice(0, 2))).toBe("Asia/Seoul")
  })

  it("keeps the newest complete roster when room copies join", () => {
    const head = (ids: string[], updatedAt: string) => ({
      room: ROOM, kind: "group" as const, createdAt: at(0),
      roster: { members: ids.map((externalId) => ({ provider: "local" as const, externalId })), updatedAt },
    })
    const older = head(["pat", "juno"], at(1))
    const newer = head(["juno", "lee"], at(2))
    for (const lines of [[older, newer], [newer, older]]) {
      expect(joinRoom(lines)!.room.roster).toEqual(newer.roster)
    }
    const empty = head([], at(3))
    expect(joinRoom([newer, empty])!.room.roster).toEqual(empty.roster)
    const sameTime = head(["sam"], at(2))
    expect(joinRoom([newer, sameTime])!.room.roster).toEqual(joinRoom([sameTime, newer])!.room.roster)
  })

  it("goes by the last time everything about someone was forgotten", () => {
    const wiped = joinWiped([{ id: "person:pat", forgotten: at(9) }, { id: "person:pat", forgotten: at(5) }, { id: "person:pat", forgotten: at(12), keepsLimits: true }])
    expect(wiped).toEqual([{ id: "person:pat", forgotten: at(9) }, { id: "person:pat", forgotten: at(12), keepsLimits: true }])
    const about = (id: string, minutes: number, more: Partial<Impression>) => thought(id, { id, formedAt: at(minutes), lastConfirmedAt: at(minutes), saidAt: at(minutes), ...more })
    const vera = { person: "vera" }
    const left = joinImpressions([
      about("before", 8, {}),
      about("after", 13, {}),
      about("to vera", 8, { about: vera, kind: "relation", with: "pat" }),
      about("vera's own", 8, { about: vera, kind: "relation", with: "juno" }),
      about("vera asked before", 8, { kind: "limit", saidBy: "vera" }),
      about("vera asked since", 11, { kind: "limit", saidBy: "vera" }),
      about("their own limit", 11, { kind: "limit", saidBy: "pat" }),
    ], wiped)
    expect(left.impressions.map((item) => item.id)).toEqual(["after", "vera's own", "vera asked since"])
  })

  it("joins what two copies guessed, also once it was set apart on both", () => {
    const guess = (more: Partial<Impression>) => thought("likes rain", { id: "i-1", of: "i", basis: "inferred", ...more })
    expect(joinImpressions([guess({}), guess({ confirmations: 2 })]).impressions).toMatchObject([{ id: "i-1", of: "i", basis: "inferred", confirmations: 2 }])
    const closed = (ruledOutBy: string) => guess({ kind: "follow_up", doneAt: at(1), ruledOutBy })
    expect(joinImpressions([closed("y"), closed("x")]).impressions).toMatchObject([{ ruledOutBy: "x" }])
    const settled = guess({ kind: "follow_up", doneAt: at(0), overtakenBy: "o-9" })
    for (const lines of [[closed("x"), settled], [settled, guess({ kind: "follow_up" })]]) expect(joinImpressions(lines).impressions).toMatchObject([{ doneAt: at(0), overtakenBy: "o-9" }])
    // The limit that ruled it out on one copy still keeps it from being written again.
    expect(joinImpressions([settled, closed("x")]).impressions).toMatchObject([{ ruledOutBy: "x" }])
    const forgotten = { id: "x", forgotten: at(1), versions: ["a"] }
    expect(joinImpressions([forgotten, { ...forgotten, versions: ["b"] }]).gone).toEqual([{ ...forgotten, versions: ["a", "b"] }])
  })

  it("comes to the same whichever side is read first", () => {
    const lines: ImpressionLine[] = [
      thought("one", { id: "i" }),
      thought("two", { id: "i", lastConfirmedAt: at(2) }),
      thought("three", { id: "i", lastConfirmedAt: at(1) }),
      { ...thought("four", { id: "k" }), formedAt: at(1) },
      { ...thought("four", { id: "k" }), formedAt: at(2), secret: false },
      { id: "gone", forgotten: at(4), versions: ["b"] },
      { id: "gone", forgotten: at(3), versions: ["a"], shared: at(1) },
      { id: "faded", letGo: at(3), versions: ["a"] },
      { id: "faded", letGo: at(5), versions: ["b"] },
    ]
    const read = (order: ImpressionLine[]) => {
      const { impressions, gone } = joinImpressions(order)
      return { impressions: impressions.sort((x, y) => x.id.localeCompare(y.id)), gone: gone.sort((x, y) => x.id.localeCompare(y.id)) }
    }
    expect(read([...lines].reverse())).toEqual(read(lines))
    expect(read([...lines, ...lines])).toEqual(read(lines))
    expect(read(lines).impressions.map((item) => item.text).sort()).toEqual(["four", "one", "three", "two"])
    expect(read(lines).gone).toEqual([{ id: "faded", letGo: at(5), versions: ["a", "b"] }, { id: "gone", forgotten: at(3), versions: ["a", "b"], shared: at(1) }])
  })
})
