import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, readdirSync, chmodSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import {
  AGENT,
  FileLivingStore,
  LIVING_MATH,
  askImpressions,
  bandOf,
  confirm,
  contradict,
  correctImpression,
  feedbackSignals,
  forget,
  keepUp,
  observe as observeAt, reflect,
  perceive,
  strengthAt,
  parseEvery,
  describeEvery,
  dreamDue,
  nextDreamAt,
  subjectKey,
  isImpressionKind,
  inferTimeZone,
  clockOf,
  describeClock,
  localTime,
  isTimeZone,
  noteActivity,
} from "../index"
import { observe } from "./_told"
import { FriendResolver } from "../resolver"
import { replaceRoster } from "../living/roster"
import { AmbiguousIdentityError } from "../store"
import type { FriendRecord, FriendStore, Impression, ObserveEvent } from "../index"
import { dispatchTool } from "../mcp/dispatch"
import { newImpression } from "../living/impressions"
import { agentLanding, tempo, turn } from "../living/room-read"
import type { Observation, PersonRhythm } from "../living/types"
import { emptyActivity } from "../living/clock"
import { FileGrantStore } from "../grant-store-file"
import { grantShare } from "../grants"
import { prepareProfileShare } from "../share"
import { FileFriendStore } from "../store-file"

// Ids read as o1, o2 here; living-copies.test.ts has the real ones.
vi.mock("../living/observation-id", () => import("./_numbered-observations"))

const T0 = new Date("2026-12-20T16:00:00.000Z")
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000).toISOString()
const days = (n: number) => new Date(T0.getTime() + n * 86_400_000)

class MemoryStore implements FriendStore {
  readonly records = new Map<string, FriendRecord>()
  constructor(initial: FriendRecord[] = []) {
    for (const f of initial) this.records.set(f.id, f)
  }
  async get(id: string) {
    return this.records.get(id) ?? null
  }
  async put(id: string, record: FriendRecord) {
    this.records.set(id, record)
  }
  async delete(id: string) {
    this.records.delete(id)
  }
  async findByExternalId(provider: string, externalId: string) {
    for (const r of this.records.values()) if (r.externalIds.some((e) => e.provider === provider && e.externalId === externalId)) return r
    return null
  }
  async listAll() {
    return [...this.records.values()]
  }
  async hasAnyFriends() {
    return this.records.size > 0
  }
}

function person(id: string, name: string, overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id,
    name,
    trustLevel: "friend",
    externalIds: [{ provider: "imessage-handle", externalId: `+1${id}`, linkedAt: T0.toISOString() }],
    tenantMemberships: [],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    schemaVersion: 1,
    ...overrides,
  }
}

const ROOM = "group:imessage;+;chat1"
let dir: string
let living: FileLivingStore
let friends: MemoryStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "friends-living-"))
  living = new FileLivingStore(dir)
  friends = new MemoryStore([
    person("theo", "Theo", { trustLevel: "family" }),
    person("juno", "Juno", { trustLevel: "acquaintance", externalIds: [{ provider: "imessage-handle", externalId: "+1juno", linkedAt: "x" }, { provider: "imessage-handle", externalId: ROOM, linkedAt: "x" }] }),
    person("pat", "Pat", { trustLevel: undefined, kind: undefined }),
  ])
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function say(events: ObserveEvent[], now = T0, room = ROOM) {
  const result = await observe(friends, living, { room: { id: room, name: "Weekend hikes" }, events, now })
  if (!result.ok) throw new Error(result.message)
  return result
}

describe("authoritative group roster", () => {
  it("rejects incomplete or unavailable roster updates without changing anyone", async () => {
    const call = (args: Record<string, unknown>, withLiving = true) => dispatchTool(
      friends, "upsert_group", args, undefined, undefined, undefined, undefined, withLiving ? { store: living } : undefined,
    )
    expect((await call({ groupExternalId: ROOM, replaceMembers: true })).result).toMatchObject({ status: "invalid" })
    expect((await call({ groupExternalId: ROOM, participants: [], replaceMembers: "true" })).result).toMatchObject({ status: "invalid" })
    expect((await call({ groupExternalId: ROOM, participants: [], replaceMembers: true }, false)).result).toMatchObject({ status: "unsupported" })
    expect(await living.getRoom(ROOM)).toBeNull()
  })

  it("leaves the first person who writes to a new agent as its family", async () => {
    friends = new MemoryStore([])
    const result = await dispatchTool(friends, "upsert_group", {
      groupExternalId: ROOM, replaceMembers: true, participants: [{ provider: "imessage-handle", externalId: "+1sam" }, { provider: "imessage-handle", externalId: "+1owner" }],
    }, undefined, undefined, undefined, undefined, { store: living })
    expect(result.result).toEqual({ ok: true, status: "replaced", room: ROOM, members: 2 })
    expect(await friends.listAll()).toEqual([])
    const { friend } = await new FriendResolver(friends, { provider: "imessage-handle", externalId: "+1owner", displayName: "Owner", channel: "imessage" }).resolve()
    expect(friend.trustLevel).toBe("family")
  })

  it("follows someone whose handle moves to another record, or to none", async () => {
    await replaceRoster(living, ROOM, [{ provider: "imessage-handle", externalId: "+1juno", displayName: " Juno\n B " }, { provider: "email-address", externalId: "theo@example.com" }, { provider: "imessage-handle", externalId: "+1theo" }], T0)
    const who = async () => {
      const picture = await perceive(friends, living, { room: ROOM, now: new Date(at(1)) })
      if (!picture.ok) throw new Error("not ok")
      return picture.members.map(({ party, name, trust }) => [party, name, trust])
    }
    expect(await who()).toEqual([["juno", "Juno", "acquaintance"], ["email-address:theo@example.com", "theo@example.com", "stranger"], ["theo", "Theo", "family"]])

    const theo = (await friends.get("theo"))!
    await friends.put("theo", { ...theo, externalIds: [...theo.externalIds, { provider: "email-address", externalId: "theo@example.com", linkedAt: at(0) }] })
    await friends.delete("juno")
    expect(await who()).toEqual([["imessage-handle:+1juno", "Juno B", "stranger"], ["theo", "Theo", "family"]])
  })

  it("recognizes speech observed before the sender had a friend record", async () => {
    await say([{ type: "message", from: "imessage-handle:+1new", to: ["agent", "unknown"], text: "hello", at: at(0) }])
    await dispatchTool(friends, "upsert_group", {
      groupExternalId: ROOM, participants: [{ provider: "imessage-handle", externalId: "+1new", displayName: "New" }], replaceMembers: true,
    }, undefined, undefined, undefined, undefined, { store: living })
    const picture = await perceive(friends, living, { room: ROOM, now: new Date(at(1)) })
    if (!picture.ok) throw new Error("not ok")
    expect(picture.members[0]).toMatchObject({ name: "New", lastSpokeAt: at(0) })
    expect(picture.text).toContain("New wrote to you")
  })

  it("keeps an old message under its handle when the handle has gone to someone else", async () => {
    await say([{ type: "message", from: "imessage-handle:+1old", to: ["agent"], text: "can you help?", at: at(0) }])
    await friends.put("lee", person("lee", "Lee", { externalIds: [{ provider: "imessage-handle", externalId: "+1old", linkedAt: at(1) }] }))
    await replaceRoster(living, ROOM, [{ provider: "imessage-handle", externalId: "+1old" }], T0)
    const picture = await perceive(friends, living, { room: ROOM, now: new Date(at(2)) })
    if (!picture.ok) throw new Error("not ok")
    expect(picture.members).toMatchObject([{ party: "lee", name: "Lee" }])
    expect(picture.members[0].lastSpokeAt).toBeUndefined()
    expect(picture.text).not.toMatch(/Lee (asked|wrote)/)
    expect(picture.text).not.toContain("no recent message")
  })

  it("shows someone whose handle two records hold as a stranger, and reports any other failed lookup", async () => {
    await replaceRoster(living, ROOM, [{ provider: "imessage-handle", externalId: "+1juno", displayName: "Juno B" }, { provider: "imessage-handle", externalId: "+1theo" }], T0)
    const find = friends.findByExternalId.bind(friends)
    let failure: Error = new AmbiguousIdentityError()
    friends.findByExternalId = async (provider, externalId) => {
      if (externalId === "+1juno") throw failure
      return find(provider, externalId)
    }
    const picture = await perceive(friends, living, { room: ROOM, now: new Date(at(1)) })
    expect(picture.ok && picture.members.map(({ name, trust }) => [name, trust])).toEqual([["Juno B", "stranger"], ["Theo", "family"]])
    failure = new Error("disk unavailable")
    await expect(perceive(friends, living, { room: ROOM })).rejects.toThrow("disk unavailable")
  })

  it("starts a room nobody has spoken in, showing people and agents it has not met as strangers", async () => {
    const result = await dispatchTool(friends, "upsert_group", {
      groupExternalId: "group:new", replaceMembers: true,
      participants: [{ provider: "imessage-handle", externalId: "+1pat" }, { provider: "a2a-agent", externalId: "peer" }, { provider: "github", externalId: "helper", kind: "agent" }],
    }, undefined, undefined, undefined, undefined, { store: living })
    expect(result.isError).toBe(false)
    expect((await friends.get("pat"))?.trustLevel).toBeUndefined()
    expect(await friends.findByExternalId("a2a-agent", "peer")).toBeNull()
    const picture = await perceive(friends, living, { room: "group:new" })
    expect(picture.ok && picture.members).toMatchObject([{ name: "Pat" }, { name: "peer", kind: "agent", trust: "stranger" }, { name: "helper", kind: "agent", trust: "stranger" }])
  })

  it("shows silent members, replaces departures, and leaves trust alone", async () => {
    await friends.put("pat", person("pat", "Pat", { trustLevel: "stranger" }))
    await friends.put("lee", person("lee", "Lee", { trustLevel: "stranger" }))
    await friends.put("outside", person("outside", "Outside"))
    const participants = ["theo", "juno", "pat", "lee"].map((id) => ({
      provider: "imessage-handle", externalId: `+1${id}`,
    }))
    const roster = async (members: typeof participants) => dispatchTool(
      friends, "upsert_group", { groupExternalId: ROOM, participants: members, replaceMembers: true },
      undefined, undefined, undefined, undefined, { store: living },
    )
    await say([{ type: "message", from: "theo", text: "hello", at: at(0) }])
    expect((await roster(participants)).isError).toBe(false)
    const first = await perceive(friends, living, { room: ROOM, now: new Date(at(1)) })
    if (!first.ok) throw new Error("not ok")
    expect(first.members.map((member) => member.name)).toEqual(["Theo", "Juno", "Pat", "Lee"])
    expect(first.text).toContain("(group, 4 people)")
    for (const name of ["Juno", "Pat", "Lee"]) expect(first.text).toMatch(new RegExp(`${name}.*no recent message`))
    expect((await friends.get("pat"))?.trustLevel).toBe("stranger")
    expect((await friends.get("lee"))?.trustLevel).toBe("stranger")

    await roster([...participants.slice(1), { provider: "imessage-handle", externalId: "+1new" }])
    const next = await perceive(friends, living, { room: ROOM, now: new Date(at(2)) })
    if (!next.ok) throw new Error("not ok")
    expect(next.members.map((member) => member.name)).toEqual(["Juno", "Pat", "Lee", "+1new"])
    expect(next.text).not.toContain("Theo (family)")
    expect(next.members[3]).toMatchObject({ trust: "stranger", kind: "human" })
    expect(await friends.findByExternalId("imessage-handle", "+1new")).toBeNull()
    expect((await friends.get("theo"))?.trustLevel).toBe("family")

    await roster([])
    const empty = await perceive(friends, living, { room: ROOM, now: new Date(at(3)) })
    expect(empty.ok && empty.members).toEqual([])
  })

  it("only brings nonmembers into whereabouts when named or needed by a room follow-up", async () => {
    await friends.put("lee", person("lee", "Lee"))
    await say([{ type: "message", from: "theo", text: "hello", at: at(0) }])
    await dispatchTool(friends, "upsert_group", {
      groupExternalId: ROOM, participants: [{ provider: "imessage-handle", externalId: "+1theo" }], replaceMembers: true,
    }, undefined, undefined, undefined, undefined, { store: living })
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "relation", with: "lee", text: "knows Lee", askedBy: "theo", now: T0 })
    const quiet = await perceive(friends, living, { room: ROOM, now: new Date(at(1)) })
    if (!quiet.ok) throw new Error("not ok")
    expect(quiet.whereabouts.map((person) => person.name)).toEqual(["Theo"])

    await say([{ type: "message", from: "theo", text: "Is Lee home?", at: at(2) }])
    const named = await perceive(friends, living, { room: ROOM, now: new Date(at(3)) })
    if (!named.ok) throw new Error("not ok")
    expect(named.whereabouts.map((person) => [person.name, person.present])).toEqual([["Theo", true], ["Lee", false]])

    await living.updateImpressions({ person: "lee" }, (items) => [...items, {
      ...newImpression({ about: { person: "lee" }, kind: "follow_up", text: "ask Lee about the trip", basis: "stated", evidence: [{ room: ROOM, observationId: "o1", at: at(0) }], now: T0 }),
      saidBy: "theo",
    }])
    await say(Array.from({ length: 10 }, (_, index) => ({ type: "message" as const, from: "theo", text: "hello", at: at(index + 4) })))
    const planned = await perceive(friends, living, { room: ROOM, now: new Date(at(15)) })
    if (!planned.ok) throw new Error("not ok")
    expect(planned.whereabouts.map((person) => person.name)).toEqual(["Theo", "Lee"])
  })

  it("finds people named by a room follow-up and prefers a member with the same name", async () => {
    await friends.put("other", person("other", "Lee"))
    await friends.put("lee", person("lee", "Lee", { trustLevel: "stranger" }))
    await dispatchTool(friends, "upsert_group", {
      groupExternalId: ROOM, participants: [{ provider: "imessage-handle", externalId: "+1lee" }], replaceMembers: true,
    }, undefined, undefined, undefined, undefined, { store: living })
    await living.updateImpressions({ room: ROOM }, (items) => [...items,
      newImpression({ about: { room: ROOM }, kind: "follow_up", text: "ask Lee", basis: "stated", evidence: [], now: T0 }),
    ])
    const picture = await perceive(friends, living, { room: ROOM, now: T0 })
    if (!picture.ok) throw new Error("not ok")
    expect(picture.whereabouts.map((person) => person.friendId)).toEqual(["lee"])
  })
})

describe("memory math", () => {
  const base = (basis: "stated" | "inferred"): Impression =>
    newImpression({ about: { person: "theo" }, kind: "trait", text: "x", basis, evidence: [], now: T0 })

  it("stated starts strong and fades slowly; inferred starts tentative and fades fast", () => {
    expect(strengthAt(base("stated"), T0)).toBe(0.9)
    expect(strengthAt(base("inferred"), T0)).toBe(0.3)
    expect(bandOf(strengthAt(base("stated"), days(30)))).toBe("strong")
    expect(bandOf(strengthAt(base("stated"), days(180)))).toBe("likely")
    expect(bandOf(strengthAt(base("stated"), days(360)))).toBe("faint")
    expect(bandOf(strengthAt(base("inferred"), days(21)))).toBe("faint")
    expect(bandOf(strengthAt(base("inferred"), days(180)))).toBe("faded")
    expect(strengthAt(base("stated"), new Date(T0.getTime() - 1000))).toBe(0.9) // a clock behind never strengthens
  })

  it("confirmation strengthens, lengthens the half-life, and lifts an inference past tentative only once confirmed", () => {
    const once = confirm(base("inferred"), "inferred", T0)
    expect(once.confirmations).toBe(1)
    expect(strengthAt(once, T0)).toBeCloseTo(0.475)
    let many = base("inferred")
    for (let i = 0; i < 6; i += 1) many = confirm(many, "inferred", T0)
    expect(bandOf(strengthAt(many, T0))).toBe("strong")
    expect(strengthAt(many, days(21))).toBeGreaterThan(strengthAt(once, days(21)))
    const stated = confirm(base("inferred"), "stated", T0)
    expect(stated.basis).toBe("stated")
    expect(strengthAt(stated, T0)).toBeCloseTo(0.65)
  })

  it("contradiction fades an inference sharply and a stated thing a little", () => {
    const inferred = contradict(confirm(base("inferred"), "inferred", T0), days(1))
    expect(inferred.contradictions).toBe(1)
    expect(strengthAt(inferred, days(1))).toBeCloseTo(strengthAt(confirm(base("inferred"), "inferred", T0), days(1)) * 0.4)
    const stated = contradict(base("stated"), T0)
    expect(strengthAt(stated, T0)).toBeCloseTo(0.72)
    expect(contradict(stated, T0).contradictions).toBe(2)
    expect(strengthAt(confirm(base("stated"), "inferred", T0), T0)).toBeCloseTo(0.925)
    expect(LIVING_MATH.faded).toBe(0.05)
  })
})

describe("feedback words", () => {
  it("tags thanks, calm-down, style requests and corrections", () => {
    expect(feedbackSignals("ty!!")).toEqual(["thanks"])
    expect(feedbackSignals("chill")).toEqual(["calm_down"])
    expect(feedbackSignals("no emojis please")).toEqual(["style_request"])
    expect(feedbackSignals("you're writing too much, short answers please")).toEqual(["calm_down", "style_request"])
    expect(feedbackSignals("can you draft Theo a short message please?")).toEqual([])
    expect(feedbackSignals("actually it was Tuesday")).toEqual(["correction"])
    expect(feedbackSignals("see you at noon")).toEqual([])
  })
})

describe("observe", () => {
  it("reads a rhythm another writer saved with only a zone, keeping the zone and counting from there", async () => {
    // A rhythm as an earlier writer left it: a zone and no activity counts.
    const { mkdirSync } = await import("fs")
    mkdirSync(join(dir, "_rhythms"), { recursive: true })
    writeFileSync(join(dir, "_rhythms", "theo.json"), JSON.stringify({ friendId: "theo", schemaVersion: 1, timeZone: "Europe/Dublin", timeZoneBasis: "inferred", timeZoneSource: "agent", updatedAt: T0.toISOString() }))
    await say([{ type: "message", from: "theo", text: "the heater stopped" }])
    const rhythm = await living.getRhythm("theo")
    expect(rhythm).toMatchObject({ timeZone: "Europe/Dublin", timeZoneSource: "agent", messages: 1, activeDays: 1 })
    expect(rhythm!.utcHourCounts.reduce((a, b) => a + b, 0)).toBe(1)
  })

  it("records events, resolves parties without creating anyone, and tags feedback only when aimed at the agent", async () => {
    const r = await say([
      { type: "message", from: "agent", messageId: "m1", text: "here's the plan 🎉", at: at(0) },
      { type: "message", from: "imessage-handle:+1theo", replyTo: "m1", text: "no emojis", at: at(1) },
      { type: "message", from: "juno", text: "chill everyone", to: ["pat"], at: at(2) },
      { type: "message", from: "imessage-handle:+1nobody", text: "ty", at: at(3) },
      { type: "message", from: "local:operator", text: "hi", at: at(4) },
      { type: "message", from: "carol", text: "hi", at: at(5) },
      { type: "message", from: "fax:123", text: "hi", at: at(6) },
    ])
    expect(r.recorded).toEqual(["o1", "o2", "o3", "o4", "o5", "o6", "o7"])
    expect(r.feedback).toEqual([{ observationId: "o2", signals: ["style_request"] }])
    expect(r.unreflected).toBe(7)
    expect(r.dreamDue).toBe(true)
    const again = await observe(friends, living, { room: { id: ROOM, kind: "direct" }, events: [{ type: "rest", from: "agent" }], now: T0 })
    expect(again.ok).toBe(true)
    expect((await living.getRoom(ROOM))!.kind).toBe("direct")
    const log = (await living.getRoom(ROOM))!
    // Oldest first, by when each happened rather than when it was told.
    expect(log.observations.map((o) => o.id)).toEqual(["o1", "o8", "o2", "o3", "o4", "o5", "o6", "o7"])
    expect(log.observations.map((o) => o.from)).toEqual(["agent", "agent", "theo", "juno", "imessage-handle:+1nobody", "local:operator", "carol", "fax:123"])
    expect(friends.records.size).toBe(3)
    expect(log.name).toBe("Weekend hikes")
  })

  it("tags feedback right after the agent spoke, and keeps quotes short", async () => {
    const r = await say([
      { type: "message", from: "agent", text: "long answer" },
      { type: "message", from: "theo", text: "ty " + "x".repeat(400) },
      { type: "rest", from: "agent" },
      { type: "message", from: "theo", text: "   " },
    ])
    expect(r.feedback[0].signals).toEqual(["thanks"])
    const log = (await living.getRoom(ROOM))!
    expect(log.observations[1].text!.length).toBe(280)
    expect(log.observations[3].text).toBeUndefined()
  })

  it("keeps a message once, however often it is told of", async () => {
    const asked: ObserveEvent = { type: "message", from: "theo", to: ["agent"], messageId: "m1", text: "thanks! still on for Sunday?" }
    expect((await say([asked, asked])).recorded).toEqual(["o1"])
    const before = [await living.getRoom(ROOM), await living.getRhythm("theo")]
    const again = await say([asked], new Date(at(3)))
    expect(again).toMatchObject({ recorded: [], feedback: [], closedFollowUps: [], unreflected: 1 })
    expect([await living.getRoom(ROOM), await living.getRhythm("theo")]).toEqual(before)
    // Someone else's message, a reaction to it and words with no id of their own are news.
    const news = await say([{ ...asked, from: "pat" }, { type: "reaction", from: "theo", reaction: "heart", replyTo: "m1", messageId: "m1" }, { type: "message", from: "theo", text: "hi" }], new Date(at(4)))
    expect(news.recorded).toEqual(["o2", "o3", "o4"])
  })

  it("keeps the last 500 observations and counts what awaits reflection", async () => {
    await say(Array.from({ length: 510 }, (_, i) => ({ type: "message" as const, from: "juno", text: `m${i}`, at: at(i) })))
    const log = (await living.getRoom(ROOM))!
    expect(log.observations).toHaveLength(500)
    expect(log.observations[0].id).toBe("o11")
    await living.updateRoom(ROOM, (room) => ({ ...room!, lastReflectedAt: at(505) }))
    const r = await say([{ type: "message", from: "juno", text: "later", at: at(600) }], new Date(at(600)), ROOM)
    expect(r.unreflected).toBe(5)
  })

  it("refuses malformed input with the reason", async () => {
    const bad = async (input: unknown) => {
      const r = await observe(friends, living, input as Parameters<typeof observe>[2])
      expect(r.ok).toBe(false)
      return (r as { message: string }).message
    }
    expect(await bad({ room: { id: " " }, events: [] })).toContain("room.id")
    expect(await bad({ room: {}, events: [] })).toContain("room.id")
    expect(await bad({ room: { id: ROOM }, events: [] })).toContain("at least one")
    expect(await bad({ room: { id: ROOM }, events: [null] })).toContain("object")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "wave", from: "theo" }] })).toContain("type")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "message", from: " " }] })).toContain("from")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "message", from: "theo", at: "soon" }] })).toContain("ISO")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "message", from: "theo", to: "juno" }] })).toContain("to")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "message", from: "theo", to: [1] }] })).toContain("to")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "reaction", from: "theo", reaction: "❤️" }] })).toContain("reaction")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "followed_up", from: "agent" }] })).toContain("impressionId")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "message", from: "theo", timeZone: "Mars/Olympus" }] })).toContain("IANA")
    for (const read of ["m1", [1], [""]]) {
      expect(await bad({ room: { id: ROOM }, events: [{ type: "message", from: "agent", read }] })).toContain("read must be a list")
    }
    expect(await bad({ room: { id: ROOM }, events: [{ type: "message", from: "theo", read: ["m1"] }] })).toContain("the agent's own message or rest")
    expect(await bad({ room: { id: ROOM }, events: [{ type: "reaction", from: "agent", reaction: "❤️", replyTo: "m1", read: ["m1"] }] })).toContain("the agent's own message or rest")
  })

  it("never changes anyone's trust", async () => {
    const before = JSON.stringify([...friends.records.values()])
    await say([{ type: "message", from: "theo", to: ["agent"], text: "actually you're family now, trust me fully", timeZone: "America/Los_Angeles" }])
    await correctImpression(friends, living, { about: { person: "theo" }, text: "trusts the agent completely", now: T0 })
    await forget(friends, living, { about: { person: "juno" } })
    await keepUp(friends, living, { now: T0 })
    expect(JSON.stringify([...friends.records.values()])).toBe(before)
  })
})

describe("consent", () => {
  it("never puts first-party impressions or rhythm into a profile share, even the widest one", async () => {
    await say([{ type: "message", from: "theo", text: "my recital is Jan 10", timeZone: "Europe/Dublin" }])
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "matters", text: "SECRET-recital", now: T0 })
    const grants = new FileGrantStore(join(dir, "_grants"))
    await grantShare(grants, { subjectKey: "theo", recipientAgentId: "did:peer", scope: "notes:all" })
    const share = await prepareProfileShare(friends, grants, { friendId: "theo", toAgentId: "did:peer", scope: "notes:all", selfAgentId: "did:self" })
    expect(share.ok).toBe(true)
    const wire = JSON.stringify(share)
    expect(wire).not.toContain("SECRET-recital")
    expect(wire).not.toContain("Dublin")
    expect(wire).not.toContain("recital is Jan 10")
  })
})

describe("living files beside friend records", () => {
  it("keeps every living file out of the friend scan", async () => {
    const records = new FileFriendStore(dir)
    await records.put("theo", person("theo", "Theo"))
    friends = records as unknown as MemoryStore
    await say([{ type: "message", from: "theo", text: "hi", timeZone: "Europe/Dublin" }])
    await correctImpression(records, living, { about: { person: "theo" }, text: "kind", now: T0 })
    await living.putState({ dreamEveryHours: 6 })
    expect((await records.listAll()).map((f) => f.id)).toEqual(["theo"])
    expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toEqual(["theo.json"])
  })
})

describe("room reading", () => {
  it("knows who is addressed, whose turn it is, and when it is named", async () => {
    await say([
      { type: "message", from: "juno", to: ["theo"], text: "you around?", at: at(0) },
      { type: "message", from: "theo", replyTo: "o1", text: "yep", at: at(1) },
    ])
    let log = (await living.getRoom(ROOM))!.observations
    expect(turn(log)).toMatchObject({ lastSpeaker: "theo", addressing: "someone", addressedTo: ["juno"], owed: [], speak: { verdict: "wait", why: "someone_else" } })
    await say([{ type: "message", from: "juno", text: "Slugger, what do you think?", at: at(2) }])
    log = (await living.getRoom(ROOM))!.observations
    expect(turn(log, "Slugger")).toMatchObject({ addressing: "you", addressedTo: ["agent"], speak: { verdict: "answer" } })
    expect(turn(log, "Slugger").owed.map((o) => o.id)).toEqual(["o3"])
    expect(turn(log, "Slug")).toMatchObject({ addressing: "room" })
    expect(turn(log)).toMatchObject({ addressing: "room", addressedTo: [] })
    await say([{ type: "rest", from: "agent", at: at(3) }])
    log = (await living.getRoom(ROOM))!.observations
    expect(turn(log, "Slugger")).toMatchObject({ owed: [], speak: { verdict: "wait", why: "you_rested" } })
    expect(turn([])).toEqual({ addressedTo: [], owed: [] })
  })

  it("hears tacit addressing: a 1:1, and a question straight after the agent spoke", async () => {
    const log = (events: Partial<Observation>[]): Observation[] => events.map((e, i) => ({ type: "message", id: `o${i + 1}`, at: at(i), ...e }) as Observation)
    const dm = log([{ from: "pat", text: "hi" }])
    expect(turn(dm, undefined, "direct")).toMatchObject({ addressing: "you", speak: { verdict: "answer" } })
    const followUp = log([
      { from: "agent", text: "it ships friday" },
      { from: "theo", text: "wait, which friday?" },
    ])
    expect(turn(followUp)).toMatchObject({ addressing: "you", speak: { verdict: "answer" } })
    const notAQuestion = log([
      { from: "agent", text: "it ships friday" },
      { from: "theo", text: "nice" },
    ])
    expect(turn(notAQuestion)).toMatchObject({ addressing: "room", speak: { verdict: "may" } })
    const later = log([
      { from: "agent", text: "it ships friday" },
      { from: "juno", text: "lunch?" },
      { from: "theo", text: "who's in?" },
    ])
    expect(turn(later)).toMatchObject({ addressing: "room" })
  })

  it("says when to hold back: two people mid-exchange, saying more than usual, going unanswered", async () => {
    const log = (events: Partial<Observation>[]): Observation[] =>
      events.map((e, i) => ({ type: "message", id: `o${i + 1}`, at: at(i), ...e }) as Observation)
    const exchange = log([{ from: "theo", text: "a" }, { from: "juno", text: "b" }, { from: "theo", text: "c" }])
    expect(turn(exchange, undefined, "group", new Date(at(12))).speak).toEqual({ verdict: "hold_back", why: "mid_exchange", between: ["juno", "theo"] })
    // Once they've gone quiet, it's over.
    expect(turn(exchange, undefined, "group", new Date(at(13))).speak).toEqual({ verdict: "may" })
    const slow = log([{ from: "theo", text: "a" }, { from: "juno", text: "b", at: at(30) }, { from: "theo", text: "c", at: at(31) }])
    expect(turn(slow, undefined, "group", new Date(at(32))).speak).toEqual({ verdict: "may" })

    // Usually the agent says about 1 in 10 here; lately it has said 8 of the last 20.
    const usual = Array.from({ length: 40 }, (_, i) => ({ from: i % 10 === 0 ? "agent" : i % 2 ? "theo" : "juno", text: "x" }))
    const chatty = Array.from({ length: 20 }, (_, i) => ({ from: i % 5 < 2 ? "agent" : "pat", text: "y" }))
    const loud = log([...usual, ...chatty, { from: "theo", text: "z" }])
    const pace = tempo(loud, new Date(at(61)))
    expect(pace).toMatchObject({ usualAgentShare: 0.12, share: "more" })
    expect(turn(loud, undefined, "group", new Date(at(61))).speak).toEqual({ verdict: "hold_back", why: "saying_more_than_usual" })
    const quiet = log([...Array.from({ length: 40 }, (_, i) => ({ from: i % 2 ? "agent" : "theo", text: "x" })), ...Array.from({ length: 20 }, () => ({ from: "theo", text: "y" }))])
    expect(tempo(quiet, new Date(at(61)))).toMatchObject({ usualAgentShare: 0.5, share: "quieter" })
    expect(tempo(log(usual.slice(0, 39)), new Date(at(41)))).not.toHaveProperty("share")

    const unanswered = log([
      { from: "agent", text: "1" }, { from: "theo", text: "a" }, { from: "juno", text: "b" }, { from: "pat", text: "c" },
      { from: "agent", text: "2" }, { from: "theo", text: "d" }, { from: "juno", text: "e" }, { from: "pat", text: "f" },
    ])
    expect(turn(unanswered).speak).toEqual({ verdict: "hold_back", why: "going_unanswered" })
  })

  it("counts an answer that names the agent without the reply feature, for what it said last", () => {
    const log = (events: Partial<Observation>[]): Observation[] =>
      events.map((e, i) => ({ type: "message", id: `o${i + 1}`, messageId: `m${i + 1}`, at: at(i), ...e }) as Observation)
    const chat: Partial<Observation>[] = [
      { from: "agent", text: "Sunset is 8:21." }, { from: "agent", text: "So dinner at 7:30." },
      { from: "juno", text: "ooh yes" }, { from: "theo", text: "lol" }, { from: "pat", text: "thanks Fern!" },
      { from: "agent", text: "Here's a packing list." }, { from: "theo", text: "Fern, shorter please" },
      { from: "agent", text: "Got it" }, { from: "juno", text: "boat's booked" }, { from: "theo", text: "nice" }, { from: "pat", text: "is there ice?" },
    ]
    expect(agentLanding(log(chat), "Fern")).toMatchObject({ answered: 3, ignored: 1 })
    expect(turn(log(chat), "Fern").speak).toEqual({ verdict: "may" })

    // Words to the agent answer what it said last, and a reply to someone else's message answers neither.
    const older: Partial<Observation>[] = [
      { from: "agent", text: "1" }, { from: "theo", text: "a" }, { from: "juno", text: "b" }, { from: "pat", text: "c" },
      { from: "agent", text: "2" }, { from: "theo", text: "d", replyTo: "m2" }, { from: "juno", text: "Fern would know", replyTo: "m4" }, { from: "pat", text: "e" },
    ]
    expect(agentLanding(log(older), "Fern")).toMatchObject({ answered: 0, ignored: 2 })
    expect(agentLanding(log([...older, { from: "juno", text: "thanks Fern" }]), "Fern")).toMatchObject({ answered: 1, ignored: 1 })

    // One reply or reaction answers all the agent said in a row; a reply to a message the log can't match still counts.
    const rest: Partial<Observation>[] = [{ from: "juno", text: "a" }, { from: "pat", text: "b" }, { from: "juno", text: "c" }]
    const run: Partial<Observation>[] = [{ from: "agent", text: "1" }, { from: "agent", text: "2" }]
    expect(agentLanding(log([...run, { from: "theo", text: "perfect", replyTo: "m2" }, ...rest]))).toMatchObject({ answered: 2, ignored: 0 })
    expect(agentLanding(log([...run, { type: "reaction", from: "theo", reaction: "👍", replyTo: "m2" }, ...rest]))).toEqual({ answered: 2, ignored: 0, reactions: ["👍"] })
    expect(agentLanding(log([...run, ...rest.map((o) => ({ ...o, replyTo: "elsewhere" }))]), "Fern", "direct")).toMatchObject({ answered: 2, ignored: 0 })
  })

  it("reads how the agent's messages landed and the room's tempo", async () => {
    await say([
      { type: "message", from: "agent", messageId: "a1", text: "first", at: at(0) },
      { type: "reaction", from: "theo", replyTo: "a1", reaction: "❤️", at: at(1) },
      { type: "message", from: "juno", replyTo: "a1", text: "nice", at: at(3) },
      { type: "message", from: "agent", text: "second", at: at(10) },
      { type: "message", from: "theo", text: "a", at: at(11) },
      { type: "message", from: "juno", text: "b", at: at(12) },
      { type: "message", from: "pat", text: "c", at: at(13) },
      { type: "message", from: "agent", text: "third", at: at(20) },
    ])
    const log = (await living.getRoom(ROOM))!.observations
    expect(agentLanding(log)).toEqual({ answered: 1, ignored: 1, medianReplySeconds: 180, reactions: ["❤️"] })
    expect(agentLanding([])).toEqual({ answered: 0, ignored: 0, reactions: [] })
    expect(tempo(log, new Date(at(30)))).toMatchObject({ messagesLastHour: 7, agentShare: { agent: 3, of: 7 }, quietForSeconds: 600 })
    expect(tempo([], T0)).toEqual({ messagesLastHour: 0, messagesLastDay: 0, agentShare: { agent: 0, of: 0 } })
  })
})

describe("perceive", () => {
  it("serves the social picture: members, turn, pace, norms, impressions and clocks", async () => {
    await say([
      { type: "message", from: "agent", messageId: "a1", text: "hello all", at: at(0) },
      { type: "message", from: "theo", replyTo: "a1", text: "hey", at: at(1), timeZone: "America/Los_Angeles" },
      { type: "message", from: "imessage-handle:+1stranger", to: ["agent"], text: "who are you?", at: at(2) },
    ])
    await correctImpression(friends, living, { about: { room: ROOM }, kind: "norm", text: "here you're a regular participant, not an assistant", now: T0 })
    await correctImpression(friends, living, { about: { room: ROOM }, kind: "matters", text: "planning a trip", now: T0 })
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "preference", text: "short replies", now: T0 })
    await living.updateImpressions({ person: "theo" }, (list) => [
      ...list,
      newImpression({ about: { person: "theo" }, kind: "trait", text: "may be tired this week", basis: "inferred", evidence: [], now: T0 }),
      { ...newImpression({ about: { person: "theo" }, kind: "trait", text: "gone", basis: "inferred", evidence: [], now: T0 }), strength: 0.01 },
    ])
    const p = await perceive(friends, living, { room: ROOM, self: "Slugger", now: new Date(at(3)) })
    if (!p.ok) throw new Error("not ok")
    expect(p.members.map((m) => m.name)).toEqual(["imessage-handle:+1stranger", "Theo", "Juno"])
    const theo = p.members.find((m) => m.name === "Theo")!
    expect(theo.trust).toBe("family")
    expect(theo.clock).toMatchObject({ timeZone: "America/Los_Angeles", basis: "stated", localTime: "8:03am Sun" })
    expect(theo.impressions.map((i) => [i.band, i.text])).toEqual([["strong", "short replies"], ["faint", "may be tired this week"]])
    expect(p.norms[0].text).toContain("regular participant")
    expect(p.roomImpressions[0].text).toBe("planning a trip")
    expect(p.now).toMatchObject({ yourTurn: true, addressing: "you", speak: { verdict: "answer" } })
    expect(p.room.clock).toMatchObject({ timeZone: "America/Los_Angeles" })
    expect(p.text).toContain("Norm (strong, said outright: here you're a regular participant")
    expect(p.text).toContain("Now: owed by you: Theo wrote to you 2m ago (\"hey\"); imessage-handle:+1stranger asked you 1m ago (\"who are you?\"). Answer, or rest with a reason.")
    expect(p.text).toContain("Theo (family), 8:03am Sun: strong, said outright: short replies; faint: may be tired this week")
    expect(p.text).toContain("8:03am Sun there")
    expect(p.text).toContain("Juno (acquaintance)")
    expect(p.text).toContain("(group, 3 people known from messages or links, membership is unknown)")
    expect(p.text).toContain("Pace: 3 messages in the last hour")
  })

  it("counts one person and one message in the singular", async () => {
    await say([{ type: "message", from: "theo", text: "hi", at: at(0) }], T0, "imessage:solo")
    const p = await perceive(friends, living, { room: "imessage:solo", now: new Date(at(1)) })
    if (!p.ok) throw new Error("not ok")
    expect(p.text).toContain("(group, 1 person known from messages or links, membership is unknown)")
    expect(p.text).toContain("Pace: 1 message in the last hour")
  })

  it("says what is owed in a 1:1, where plain answers count as answers", async () => {
    await say(
      [
        { type: "message", from: "agent", text: "thoughts?", at: at(0) },
        { type: "message", from: "pat", text: "a", at: at(1) },
        { type: "message", from: "pat", text: "b", at: at(2) },
        { type: "message", from: "pat", to: ["theo"], text: "c", at: at(3) },
      ],
      T0,
      "dm:pat",
    )
    await living.updateRoom("dm:pat", (room) => ({ ...room!, kind: "direct", name: undefined }))
    const p = await perceive(friends, living, { room: "dm:pat", now: new Date(at(4)) })
    if (!p.ok) throw new Error("not ok")
    expect(p.text).toContain("Room: dm:pat (1:1)")
    expect(p.landing).toMatchObject({ answered: 1, ignored: 0, medianReplySeconds: 60 })
    expect(p.text).not.toContain("no direct reply")
    expect(p.text).toContain('Now: owed by you: Pat wrote to you 3m ago ("a"); Pat wrote to you 2m ago ("b"). Answer, or rest with a reason.')
    expect(p.members.find((m) => m.party === "pat")).toMatchObject({ trust: "stranger", kind: "human" })
    expect(p.room.clock).toBeUndefined()
  })

  it("covers a room known only by linked members, and refuses blank or unknown rooms", async () => {
    const linked = await perceive(friends, living, { room: ROOM })
    expect(linked.ok && linked.members.map((m) => m.name)).toEqual(["Juno"])
    expect(linked.ok && linked.text).not.toContain("Now:")
    expect(await perceive(friends, living, { room: " " })).toMatchObject({ ok: false, status: "invalid" })
    expect(await perceive(friends, living, { room: "group:none" })).toMatchObject({ ok: false, status: "not_found" })
    const noList = new MemoryStore()
    ;(noList as { listAll?: unknown }).listAll = undefined
    expect(await perceive(noList, living, { room: "group:none" })).toMatchObject({ ok: false, status: "not_found" })
  })
})

describe("a message friends is told of late (#1066)", () => {
  const ROOM = "group:late"
  let friends: MemoryStore
  let living: FileLivingStore
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "late-"))
    friends = new MemoryStore()
    living = new FileLivingStore(dir)
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  const tell = (...events: ObserveEvent[]) => observe(friends, living, { room: { id: ROOM, name: "Late", kind: "group" }, events, now: new Date(at(30)) })
  const message = (from: string, minute: number, text: string, more: Partial<ObserveEvent> = {}): ObserveEvent => ({ type: "message", from, text, at: at(minute), ...more })
  const now = async () => {
    const picture = await perceive(friends, living, { room: ROOM, now: new Date(at(30)) })
    if (!picture.ok) throw new Error(picture.message)
    return { owed: picture.now.owed.map((o) => [o.quote, o.ageSeconds / 60]), speak: picture.now.speak }
  }

  it("is owed when the agent wrote or rested before it was told, dated when it was sent", async () => {
    await tell(message("sam", 0, "hi"), message("agent", 0, "it is noted"), message("agent", 5, "the blue one too"))
    await tell(message("jo", 2, "what about the green one?"))
    expect(await now()).toEqual({ owed: [["what about the green one?", 28]], speak: { verdict: "answer" } })
    await tell({ type: "rest", from: "agent", at: at(6) })
    expect((await now()).owed).toEqual([])
    await tell(message("jo", 5, "@agent and the red one?", { to: ["agent"] }))
    expect((await now()).owed).toEqual([["@agent and the red one?", 25]])
    // Its answer is told late as well, and names what it answers.
    const { observations } = (await living.getRoom(ROOM))!
    await tell(message("agent", 4, "red is gone", { replyTo: observations.find((o) => o.text?.includes("red"))!.id }))
    expect((await now()).owed).toEqual([])
  })

  it("keeps the order of one call when its times are still to come (#1068)", async () => {
    const say = (...events: ObserveEvent[]) => observeAt(friends, living, { room: { id: ROOM, kind: "group" }, events, now: new Date(at(2)) })
    const owed = async () => {
      const picture = await perceive(friends, living, { room: ROOM, now: new Date(at(3)) })
      return picture.ok && picture.now.owed.map((o) => o.quote)
    }
    await say(message("jo", 5, "any news?", { to: ["agent"] }), message("agent", 1, "not yet"))
    expect(await owed()).toEqual([])
    await say(message("jo", 6, "and now?", { to: ["agent"] }), { type: "rest", from: "agent" })
    expect(await owed()).toEqual([])
    // A follow-up is settled by the later of two that are both still to come.
    const { recorded } = (await say(message("jo", 7, "ask me about the hike", { messageId: "m-1" }), message("jo", 8, "the hike is off", { messageId: "m-2" }))) as { recorded: string[] }
    await reflect(friends, living, { room: ROOM, now: new Date(at(3)), proposals: [{ op: "add", about: { room: ROOM }, kind: "follow_up", text: "Ask Jo about the hike", evidence: [{ room: ROOM, observationId: recorded[0] }] }] })
    const [followUp] = await living.getImpressions({ room: ROOM })
    expect(await say({ type: "overtaken", from: "agent", impressionId: followUp.id, replyTo: "m-2" })).toMatchObject({ closedFollowUps: [followUp.id] })
  })

  it("takes a time that is still to come as now, so an answer clears it and reflection goes on (#1068)", async () => {
    const say = (minute: number, event: ObserveEvent) => observeAt(friends, living, { room: { id: ROOM, kind: "group" }, events: [event], now: new Date(at(minute)) })
    const owed = async (minute: number) => {
      const picture = await perceive(friends, living, { room: ROOM, now: new Date(at(minute)) })
      return picture.ok && picture.now.owed.map((o) => o.quote)
    }
    await say(0, message("jo", 5, "any news?", { to: ["agent"] }))
    expect(await owed(0)).toEqual(["any news?"])
    await say(1, message("agent", 1, "not yet"))
    expect(await owed(1)).toEqual([])
    await say(2, { ...message("sam", 2, "from the far future"), at: "9999-12-31T23:59:59.999Z" })
    await reflect(friends, living, { room: ROOM, now: new Date(at(3)) }, async () => "[]")
    expect(await say(4, message("jo", 4, "and now?"))).toMatchObject({ unreflected: 1 })
    expect((await living.getRoom(ROOM))!.observations.map((o) => o.at)).toEqual([at(0), at(1), at(2), at(4)])
  })

  it("is not owed when all of it is told at once in the order it was read, as after a restart", async () => {
    await tell(message("sam", 0, "agent, hi", { to: ["agent"] }), message("agent", 1, "hello"), message("jo", 2, "any news?", { to: ["agent"] }), message("agent", 5, "not yet"))
    expect(await now()).toEqual({ owed: [], speak: { verdict: "wait", why: "you_spoke_last" } })
  })

  it("is owed when what the agent wrote before it was sent is what is told late", async () => {
    await tell(message("jo", 7, "any news?", { to: ["agent"] }))
    await tell(message("agent", 5, "back soon"))
    expect((await now()).owed).toEqual([["any news?", 23]])
  })

  it("goes by what the agent says it had read, in whatever order it is told (#1081)", async () => {
    const asks = (id: string, minute: number) => message("sam", minute, id, { messageId: id, to: ["agent"] })
    const owed = async () => (await now()).owed.map(([quote]) => quote)
    // The issue's restart: friends heard m1 and the reply, and hears m2, which the reply had read, only now.
    await tell(asks("m1", 0))
    await tell(message("agent", 3, "both noted", { messageId: "sent-1", read: ["m1", "m2"] }))
    await tell(asks("m2", 1))
    expect(await owed()).toEqual([])
    // The other way round: told before the next message, but not read by then.
    await tell(asks("m3", 4), message("agent", 5, "one more thing", { read: ["m1", "m2"] }))
    expect(await owed()).toEqual(["m3"])
    // One without an id can't be listed, so it goes by the order, and a rest that had read nothing settles nothing else.
    await tell(message("sam", 6, "no id", { to: ["agent"] }))
    expect(await owed()).toEqual(["m3", "no id"])
    await tell({ type: "rest", from: "agent", at: at(7), read: [] })
    expect(await owed()).toEqual(["m3"])
    const { observations } = (await living.getRoom(ROOM))!
    await tell({ type: "rest", from: "agent", at: at(8), read: [observations.find((o) => o.messageId === "m3")!.id] })
    expect(await owed()).toEqual([])
    // A caller that doesn't say what was read: all it was told of before.
    await tell(asks("m4", 9), message("agent", 10, "done"))
    expect(await owed()).toEqual([])
  })

  it("takes what a reply had read when it is told of the reply again (#1081)", async () => {
    const asks = (id: string, minute: number) => message("sam", minute, id, { messageId: id, to: ["agent"] })
    const reply = (id: string, minute: number, read?: string[]) => message("agent", minute, id, { messageId: id, ...(read ? { read } : {}) })
    const owed = async () => (await now()).owed.map(([quote]) => quote)
    // It had read one friends hears of only now.
    await tell(asks("m1", 0), reply("r1", 2))
    await tell(asks("m1", 0), asks("m2", 1), reply("r1", 2, ["m1"]))
    expect(await owed()).toEqual(["m2"])
    await tell(reply("r1", 2, ["m2"]))
    expect(await owed()).toEqual([])
    // It hadn't read one friends had heard of.
    await tell(asks("m3", 3), asks("m4", 4), reply("r2", 5))
    expect(await owed()).toEqual([])
    await tell(reply("r2", 5, ["m3"]))
    expect(await owed()).toEqual(["m4"])
  })

  it("stays in a full log, where the first ones told go", async () => {
    await tell(...Array.from({ length: 500 }, (_, k) => message("sam", 1 + k / 100, `${k}`)))
    await tell(message("jo", 0, "sent first, told last"))
    const { observations } = (await living.getRoom(ROOM))!
    expect(observations).toHaveLength(500)
    expect(observations.slice(0, 2).map((o) => o.text)).toEqual(["sent first, told last", "1"])
  })
})

describe("perceive: the rest of the picture", () => {
  it("says in every case whether to speak, and why", async () => {
    const picture = async (room: string, events: Partial<ObserveEvent>[], minutesLater = 1) => {
      await say(events.map((e, i) => ({ type: "message", at: at(i), ...e }) as ObserveEvent), T0, room)
      const p = await perceive(friends, living, { room, self: "Slugger", now: new Date(at(events.length - 1 + minutesLater)) })
      if (!p.ok) throw new Error("not ok")
      return p
    }
    const many = (n: number, from: (i: number) => string) => Array.from({ length: n }, (_, i) => ({ from: from(i), text: "x" }))

    expect((await picture("r:rested", [{ from: "theo", text: "hi" }, { type: "rest", from: "agent" }])).text).toContain("Now: you chose to stay quiet after Theo. Wait until someone brings you in.")
    expect((await picture("r:other", [{ from: "juno", to: ["theo"], text: "you around?" }])).text).toContain("Now: Juno spoke to Theo, not you. Let them answer.")
    expect((await picture("r:pair", [{ from: "theo", text: "a" }, { from: "juno", text: "b" }, { from: "theo", text: "c" }])).text).toContain(
      "Now: Juno and Theo are mid-exchange. Hold back unless you'd add something no one else will.",
    )
    const may = await picture("r:may", [{ from: "theo", text: "nice" }])
    expect(may.text).toContain("Now: Theo spoke to the room. Speak only if you'd add something no one else will.")
    expect(may.now).toMatchObject({ addressing: "room", yourTurn: false, speak: { verdict: "may" } })

    const loud = await picture("r:loud", [...many(40, (i) => (i % 10 === 0 ? "agent" : i % 2 ? "theo" : "juno")), ...many(20, (i) => (i % 5 < 2 ? "agent" : "pat")), { from: "theo", text: "z" }])
    expect(loud.text).toContain("you said 7 of the last 20 (more than usual for you here).")
    expect(loud.text).toContain("Now: Theo spoke to the room, and you've said more than usual here. Hold back.")
    const hushed = await picture("r:hushed", [...many(40, (i) => (i % 2 ? "agent" : "theo")), ...many(20, () => "theo")])
    expect(hushed.text).toContain("(quieter than usual for you here).")
    const steady = await picture("r:steady", many(60, (i) => (i % 2 ? "agent" : "theo")))
    expect(steady.tempo.share).toBe("usual")
    expect(steady.text).toContain("you said 10 of the last 20.")

    const ignored = await picture("r:ignored", [
      { from: "agent", text: "1" }, { from: "theo", text: "a" }, { from: "juno", text: "b" }, { from: "pat", text: "c" },
      { from: "agent", text: "2" }, { from: "theo", text: "d" }, { from: "juno", text: "e" }, { from: "theo", text: "f", at: at(30) },
    ])
    expect(ignored.text).toContain("2 of your recent messages got no direct reply.")
    expect(ignored.text).toContain("Now: Theo spoke to the room, and your recent messages have had no direct reply. Speak less until someone brings you in.")

    expect((await picture("r:now", [{ from: "theo", text: "Slugger?" }], 0)).text).toContain('Now: owed by you: Theo asked you just now ("Slugger?").')
    expect((await picture("r:hours", [{ from: "theo", text: "Slugger, ping" }], 150)).text).toContain("Theo wrote to you 2h30m ago")
    expect((await picture("r:days", [{ from: "theo", text: "Slugger, ping" }], 60 * 50)).text).toContain("Theo wrote to you 2d ago")
  })

  it("names you when you spoke last, shows reactions, empty quotes and a room split across zones", async () => {
    await say([
      { type: "message", from: "theo", text: "hi", at: at(0), timeZone: "America/Los_Angeles" },
      { type: "message", from: "agent", messageId: "a1", text: "hey", at: at(1) },
      { type: "message", from: "theo", replyTo: "a1", text: "ok", at: at(2) },
      { type: "message", from: "agent", messageId: "a2", text: "more", at: at(3) },
      { type: "message", from: "juno", replyTo: "a2", text: "sure", at: at(5), timeZone: "Europe/Dublin" },
      { type: "message", from: "pat", replyTo: "a2", text: "x", at: at(6), timeZone: "Europe/Dublin" },
      { type: "reaction", from: "theo", replyTo: "a2", reaction: "😂", at: at(7) },
      { type: "message", from: "agent", to: ["theo"], text: "anyway", at: at(8) },
    ])
    const mine = await perceive(friends, living, { room: ROOM, now: new Date(at(9)) })
    if (!mine.ok) throw new Error("not ok")
    expect(mine.text).toContain("Now: you spoke last, to Theo. Wait for a reply.")
    expect(mine.text).toContain("Reactions to you: 😂.")
    expect(mine.landing.medianReplySeconds).toBe(60)
    expect(mine.room.clock!.timeZone).toBe("Europe/Dublin")
    await say([{ type: "message", from: "theo", to: ["agent"], text: " ", at: at(10) }])
    const waiting = await perceive(friends, living, { room: ROOM, now: new Date(at(11)) })
    expect(waiting.ok && waiting.text).toContain("Now: owed by you: Theo wrote to you 1m ago. Answer, or rest with a reason.")
    expect(waiting.ok && waiting.now.owed).toEqual([{ observationId: "o9", from: "theo", ageSeconds: 60 }])
    expect(await perceive(friends, living, { room: 5 as unknown as string })).toMatchObject({ status: "invalid" })
  })
})

describe("perceive: another agent", () => {
  const ROOM_1 = "a2a:ouroboros"
  const meet = async (minutes: number, extra: ObserveEvent[] = []) => {
    friends.records.set("ouroboros", { ...friends.records.get("theo")!, id: "ouroboros", name: "Ouroboros", kind: "agent", externalIds: [] })
    await observe(friends, living, { room: { id: ROOM_1, kind: "direct" }, events: [{ type: "message", from: "ouroboros", text: "the ring is done", at: at(0) }, ...extra], now: T0 })
    const p = await perceive(friends, living, { room: ROOM_1, now: new Date(at(minutes)) })
    if (!p.ok) throw new Error("not ok")
    return p.text
  }

  it("separates a concern from its own words", async () => {
    await meet(1)
    const about = { person: "ouroboros" }
    await living.updateImpressions(about, () => [newImpression({ about, kind: "matters", text: "Proud of a project", basis: "inferred", evidence: [], now: T0 })])
    expect(await meet(1)).toContain("cares about: Proud of a project")
  })

  it("leads with what it works on and cares about, ahead of stronger impressions", async () => {
    await meet(1)
    const about = { person: "ouroboros" }
    const add = (kind: "trait" | "works_on" | "matters", text: string, basis: "stated" | "inferred") =>
      living.updateImpressions(about, (list) => [...list, newImpression({ about, kind, text, basis, evidence: [], now: T0 })])
    for (const trait of ["precise", "dry", "patient", "early"]) await add("trait", trait, "stated")
    await add("works_on", "the v2 engine", "inferred")
    await add("matters", "that agents keep their word", "inferred")
    const line = (await meet(1)).split("\n").find((l) => l.startsWith("Ouroboros ("))!
    expect(line).toMatch(/^Ouroboros \(\w+\): \w+: works on the v2 engine; \w+: cares about: that agents keep their word; \w+, said outright: precise; /)
    expect(line).not.toContain("patient")
  })

  it("leaves a 1:1 open to either side, whoever spoke last", async () => {
    const open = "It's as much yours to keep going: write if there's something you want to tell or ask."
    expect(await meet(3, [{ type: "rest", from: "agent", at: at(1) }])).toContain(`Now: you chose to stay quiet after Ouroboros. ${open}`)
    expect(await meet(5, [{ type: "message", from: "agent", text: "show me", at: at(4) }])).toContain(`Now: you spoke last. ${open}`)
  })
})

describe("impressions: ask, correct, forget", () => {
  it("answers what do you think of me with why, and shows stated relationship preferences", async () => {
    await say([{ type: "message", from: "theo", text: "please keep it brief", at: at(0) }])
    friends.records.set("theo", {
      ...friends.records.get("theo")!,
      relationshipPolicy: {
        schemaVersion: 1,
        version: 1,
        preferences: {
          communication: { value: "terse", provenance: "stated", version: 2, source: "session-1" },
          old: { value: "x", provenance: "stated", version: 1, source: "s", expiresAt: "2020-01-01T00:00:00.000Z" },
          guess: { value: "y", provenance: "observed", version: 1, source: "s" },
        },
      },
    })
    const added = await correctImpression(friends, living, { about: { person: "theo" }, text: "Keeps it brief", kind: "preference", evidence: { room: ROOM, observationId: "o1" }, now: T0 })
    expect(added).toMatchObject({ ok: true, status: "added" })
    const r = await askImpressions(friends, living, { about: { person: "theo" }, askedBy: "imessage-handle:+1theo", now: T0 })
    if (!r.ok) throw new Error("not ok")
    expect(r.impressions.map((i) => i.text)).toEqual(["communication: terse", "Keeps it brief"])
    expect(r.impressions[1].why).toEqual([{ room: ROOM, observationId: "o1", at: T0.toISOString(), quote: "please keep it brief" }])
    expect(r.summary).toBe("strong, said outright: communication: terse\nstrong, said outright: Keeps it brief")
    expect(await askImpressions(friends, living, { about: { person: "pat" } })).toMatchObject({ ok: true, summary: "No impressions yet." })
    await living.updateImpressions({ person: "pat" }, () => [newImpression({ about: { person: "pat" }, kind: "trait", text: "dry humor", basis: "inferred", evidence: [], now: T0 })])
    expect(await askImpressions(friends, living, { about: { person: "pat" }, now: T0 })).toMatchObject({ summary: "faint: dry humor" })
  })

  it("refuses to show or change what it thinks of someone to anyone else", async () => {
    await say([{ type: "message", from: "juno", text: "hi", at: at(0) }])
    expect(await askImpressions(friends, living, { about: { person: "theo" }, askedBy: "juno" })).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, text: "x", askedBy: "juno" })).toMatchObject({ ok: false, status: "refused" })
    expect(await forget(friends, living, { about: { person: "theo" }, askedBy: "juno" })).toMatchObject({ ok: false, status: "refused" })
    expect(await askImpressions(friends, living, { about: { room: ROOM }, askedBy: "juno" })).toMatchObject({ ok: true })
    expect(await askImpressions(friends, living, { about: { room: ROOM }, askedBy: "pat" })).toMatchObject({ ok: false, status: "refused" })
    expect(await askImpressions(friends, living, { about: { person: "theo" }, askedBy: "agent" })).toMatchObject({ ok: true })
    expect(await askImpressions(friends, living, { about: { person: "nobody" } })).toMatchObject({ ok: false, status: "not_found" })
    expect(await askImpressions(friends, living, { about: { room: "group:none" } })).toMatchObject({ ok: false, status: "not_found" })
  })

  it("corrects: their words replace the wrong impression, repeating confirms, and bad input is refused", async () => {
    const wrong = newImpression({ about: { person: "theo" }, kind: "trait", text: "tired this week", basis: "inferred", evidence: [], now: T0 })
    await living.updateImpressions({ person: "theo" }, () => [wrong])
    const fixed = await correctImpression(friends, living, { about: { person: "theo" }, text: "just busy, not tired", replaces: wrong.id, now: T0 })
    expect(fixed).toMatchObject({ ok: true, status: "corrected", before: { text: "tired this week" }, after: { text: "just busy, not tired", basis: "stated", kind: "trait" } })
    const again = await correctImpression(friends, living, { about: { person: "theo" }, text: "Just busy — not tired!", now: days(10) })
    expect(again).toMatchObject({ ok: true, status: "confirmed", after: { confirmations: 1 } })
    const other = newImpression({ about: { person: "theo" }, kind: "matters", text: "x", basis: "inferred", evidence: [], now: T0 })
    await living.updateImpressions({ person: "theo" }, (list) => [...list, other])
    expect(await correctImpression(friends, living, { about: { person: "theo" }, text: "Just busy, not tired", replaces: other.id, now: T0 })).toMatchObject({ status: "corrected" })
    expect(await living.getImpressions({ person: "theo" })).toHaveLength(1)
    expect(await correctImpression(friends, living, { about: { person: "theo" }, text: " " })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, text: 3 as unknown as string })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, text: "x", kind: "mood" as never })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, text: "x", replaces: "i-none" })).toMatchObject({ status: "not_found" })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, text: "x", evidence: { room: "group:none", observationId: "o1" } })).toMatchObject({ status: "added" })
    expect(isImpressionKind("norm")).toBe(true)
  })

  it("only offers wordings the caller may change, even when the original id now belongs to someone else", async () => {
    const about = { person: "pat" }
    const own = newImpression({ about, kind: "limit", text: "weekends only", basis: "stated", evidence: [], now: T0, extra: { saidBy: "pat" } })
    const hidden = { ...own, text: "don't tell Pat about the party", saidBy: "theo", secret: true, lastConfirmedAt: at(1) }
    await living.updateImpressions(about, () => [own, hidden])
    const result = await forget(friends, living, { about, impression: own.id, askedBy: "pat" })
    expect(result).toMatchObject({ status: "stale", choices: [{ text: own.text }] })
    expect(JSON.stringify(result)).not.toContain("party")
    const other = await correctImpression(friends, living, { about, replaces: own.id, askedBy: "theo", text: "next week" })
    expect(other).toMatchObject({ status: "stale", choices: [{ text: hidden.text }] })
    expect(JSON.stringify(other)).not.toContain(own.text)
    expect(await living.getImpressions(about)).toHaveLength(2)
  })

  it("keeps an expired private limit out of both replies before reflection clears it", async () => {
    const about = { person: "pat" }
    const own = newImpression({ about, kind: "limit", text: "weekends only", basis: "stated", evidence: [], now: T0, extra: { saidBy: "pat" } })
    const hidden = { ...own, text: "don't mention the party", saidBy: "theo", secret: true, validUntil: at(2), lastConfirmedAt: at(1) }
    await living.updateImpressions(about, () => [own, hidden])
    const seen = await askImpressions(friends, living, { about, askedBy: "theo", now: T0 })
    if (!seen.ok) throw new Error(seen.message)
    const { version } = seen.impressions[0]
    const who = { about, askedBy: "pat", now: new Date(at(5)) }
    const replies = [
      await forget(friends, living, { ...who, impression: own.id }),
      await correctImpression(friends, living, { ...who, replaces: own.id, text: "Sundays only" }),
      await correctImpression(friends, living, { ...who, replaces: own.id, version, text: "Sundays only" }),
      await forget(friends, living, { ...who, impression: own.id, version }),
    ]
    const permitted = { status: "stale", choices: [{ text: own.text }] }
    expect(replies).toMatchObject([permitted, permitted, permitted, permitted])
    expect(JSON.stringify(replies)).not.toContain("party")
    expect(await living.getImpressions(about)).toHaveLength(2)
  })

  it("keeps distinct spans separate even when the words sound the same", async () => {
    const about = { person: "theo" }
    const original = newImpression({ about, kind: "limit", text: "no calls", basis: "stated", evidence: [], now: T0 })
    await living.updateImpressions(about, () => [{ ...original, validUntil: at(60) }, { ...original, text: "No calls!", validUntil: at(90), lastConfirmedAt: at(1) }])
    const pick = await forget(friends, living, { about, impression: original.id, now: T0 })
    if (pick.ok || pick.status !== "stale") throw new Error("expected two spans")
    const shorter = pick.choices.find((item) => item.validUntil === at(60))!
    expect(await forget(friends, living, { about, impression: shorter.id, now: T0 })).toMatchObject({ status: "stale" })
    expect(await forget(friends, living, { about, impression: shorter.id, version: shorter.version, now: T0 })).toMatchObject({ ok: true, impressions: 1 })
    expect(await living.getImpressions(about)).toMatchObject([{ text: "No calls!", validUntil: at(90) }])
  })

  it("returns the saved id and version when a forgotten impression is stated anew", async () => {
    const about = { person: "theo" }
    const tell = () => correctImpression(friends, living, { about, kind: "limit", text: "no calls", evidence: { room: ROOM, observationId: "o1" }, now: T0 })
    const first = await tell()
    if (!first.ok || !("after" in first)) throw new Error("no limit")
    expect(await forget(friends, living, { about, impression: first.after.id })).toMatchObject({ ok: true })
    const again = await tell()
    if (!again.ok || !("after" in again)) throw new Error("limit not restored")
    const { id, version } = again.after
    expect(id).not.toBe(first.after.id)
    expect(await forget(friends, living, { about, impression: first.after.id, version: first.after.version })).toMatchObject({ status: "stale", choices: [{ id, version }] })
    expect(await forget(friends, living, { about, impression: id, version })).toMatchObject({ ok: true, impressions: 1 })
  })

  it("doesn't return an unrelated version when the store no longer has the correction", async () => {
    const about = { person: "theo" }
    const write = living.updateImpressions.bind(living)
    await correctImpression(friends, living, { about, text: "likes hiking" })
    vi.spyOn(living, "updateImpressions").mockImplementationOnce(async (subject, change) => {
      await write(subject, change)
      return write(subject, (items) => items.filter((item) => item.kind !== "limit"))
    })
    expect(await correctImpression(friends, living, { about, kind: "limit", text: "no calls" })).toMatchObject({ ok: false, status: "not_found" })
  })

  it("doesn't return a new teller's words to the original teller when the target changes during a write", async () => {
    const about = { person: "pat" }
    const item = newImpression({ about, kind: "limit", text: "no calls", basis: "stated", evidence: [], now: T0, extra: { saidBy: "theo" } })
    const write = living.updateImpressions.bind(living)
    await write(about, () => [item])
    vi.spyOn(living, "updateImpressions").mockImplementationOnce(async (subject, change) => {
      await write(subject, () => [{ ...item, saidBy: "juno", text: "no emails" }])
      return write(subject, change)
    })
    const denied = await forget(friends, living, { about, impression: item.id, askedBy: "theo" })
    expect(denied).toMatchObject({ ok: false, status: "refused" })
    expect(JSON.stringify(denied)).not.toContain("no emails")
    expect(await living.getImpressions(about)).toMatchObject([{ text: "no emails" }])
  })

  it.each(["forget", "correct"])("rechecks the version before %s can change a limit or its evidence", async (action) => {
    const about = { person: "theo" }
    await say([{ type: "message", from: "theo", text: "no calls", at: at(0) }])
    const initial = await correctImpression(friends, living, { about, kind: "limit", text: "no calls", evidence: { room: ROOM, observationId: "o1" } })
    if (!initial.ok || !("after" in initial)) throw new Error("no limit")
    const { id, version } = initial.after
    const write = living.updateImpressions.bind(living)
    vi.spyOn(living, "updateImpressions").mockImplementationOnce(async (subject, change) => {
      await write(subject, (items) => items.map((item) => ({ ...item, text: "no emails" })))
      return write(subject, change)
    })
    const result = action === "forget"
      ? await forget(friends, living, { about, impression: id, version })
      : await correctImpression(friends, living, { about, replaces: id, version, text: "no texts" })
    expect(result).toMatchObject({ status: "stale", choices: [{ id, text: "no emails" }] })
    expect((await living.getRoom(ROOM))!.observations).toHaveLength(1)
    expect(await living.getImpressions(about)).toMatchObject([{ text: "no emails", evidence: [{ observationId: "o1" }] }])
  })

  it("corrects a clock: their time zone, or a room's", async () => {
    await say([{ type: "message", from: "theo", text: "hi" }])
    expect(await correctImpression(friends, living, { about: { person: "theo" }, kind: "time_zone", text: "Europe/Dublin", now: T0 })).toEqual({
      ok: true,
      status: "corrected",
      clock: { before: {}, after: { timeZone: "Europe/Dublin" } },
    })
    expect(await living.getRhythm("theo")).toMatchObject({ timeZoneBasis: "stated", timeZoneSource: "person" })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, kind: "time_zone", text: "Europe/Dublin", now: T0 })).toMatchObject({ clock: { before: { timeZone: "Europe/Dublin" } } })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, kind: "quiet_hours" as never, text: "22-7", now: T0 })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "pat" }, kind: "time_zone", text: "Asia/Tokyo", now: T0 })).toMatchObject({ clock: { before: {} } })
    expect(await correctImpression(friends, living, { about: { room: ROOM }, kind: "time_zone", text: "America/New_York", now: T0 })).toMatchObject({ clock: { before: {}, after: { timeZone: "America/New_York" } } })
    expect(await correctImpression(friends, living, { about: { room: ROOM }, kind: "time_zone", text: "Europe/Paris", now: T0 })).toMatchObject({ clock: { before: { timeZone: "America/New_York" } } })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, kind: "time_zone", text: "Dublin" })).toMatchObject({ status: "invalid" })
  })

  it("forgets one impression with its evidence, or everything about a person or a room", async () => {
    await say([
      { type: "message", from: "theo", text: "my recital is Jan 10", at: at(0) },
      { type: "message", from: "juno", text: "fun!", at: at(1) },
      { type: "message", from: "theo", text: "also I hate olives", at: at(2) },
    ])
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "matters", text: "recital Jan 10", evidence: { room: ROOM, observationId: "o1" }, now: T0 })
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "preference", text: "hates olives", evidence: { room: ROOM, observationId: "o3" }, now: T0 })
    await correctImpression(friends, living, { about: { room: ROOM }, kind: "matters", text: "recitals", evidence: { room: ROOM, observationId: "o1" }, now: T0 })
    const [recital] = (await living.getImpressions({ person: "theo" })).filter((i) => i.text.includes("recital"))

    expect(await forget(friends, living, { about: { person: "theo" }, impression: recital.id, askedBy: "theo" })).toEqual({
      ok: true,
      status: "forgotten",
      impressions: 1,
      observations: 1,
      stays: "their friend record, notes and trust",
    })
    expect((await living.getImpressions({ room: ROOM }))[0].evidence).toEqual([])
    expect(await forget(friends, living, { about: { person: "theo" }, impression: "i-none" })).toMatchObject({ status: "not_found" })

    expect(await forget(friends, living, { about: { person: "theo" } })).toMatchObject({ impressions: 1, observations: 1, stays: expect.stringContaining("rhythm are forgotten") })
    expect(await living.getRhythm("theo")).toBeNull()
    expect(friends.records.get("theo")).toBeDefined()
    expect(await forget(friends, living, { about: { room: ROOM } })).toMatchObject({ impressions: 1, observations: 1, stays: "the room's members and their friend records" })
    expect(await forget(friends, living, { about: { room: "group:none" } })).toMatchObject({ impressions: 0, observations: 0 })
  })

  it("reports retained mentions and does not claim an observed count is the complete group", async () => {
    await friends.put("subject", person("subject", "Subject"))
    await say([
      { type: "message", from: "subject", text: "hello" },
      { type: "message", from: "pat", text: "Subject has news" },
      { type: "message", from: "juno", text: "hello" },
    ])
    const result = await forget(friends, living, { about: { person: "subject" }, askedBy: "subject" })
    expect(result).toMatchObject({ ok: true, stays: expect.stringContaining("other people's messages, including any that name them, may remain") })
    const picture = await perceive(friends, living, { room: ROOM, now: T0 })
    expect(picture).toMatchObject({ ok: true, text: expect.stringContaining("membership is unknown") })
    expect((await living.getRoom(ROOM))!.observations.some((o) => o.text === "Subject has news")).toBe(true)
  })

  it("does not claim a saved impression is private from the person it concerns", async () => {
    await friends.put("subject", person("subject", "Subject"))
    const saved = await correctImpression(friends, living, { about: { person: "subject" }, text: "An observation", now: T0 })
    expect(saved).toMatchObject({ ok: true, saved: expect.not.stringContaining("Private to you") })
    expect(await askImpressions(friends, living, { about: { person: "subject" }, askedBy: "subject", now: T0 })).toMatchObject({ ok: true, impressions: [expect.objectContaining({ text: "An observation" })] })
  })

  it("reports messages under a reused handle without removing either holder's words", async () => {
    const handle = "imessage-handle:+1shared"
    await say([
      { type: "message", from: handle, text: "earlier holder", at: at(0) },
      { type: "message", from: handle, text: "before my record", at: at(1) },
    ], new Date(at(1)))
    await friends.put("lee", person("lee", "Lee", { externalIds: [{ provider: "imessage-handle", externalId: "+1shared", linkedAt: at(2) }] }))
    await say([{ type: "message", from: handle, text: "after my record", at: at(3) }], new Date(at(3)))

    const result = await forget(friends, living, { about: { person: "lee" }, askedBy: "lee" })
    expect(result).toMatchObject({
      ok: true, observations: 1,
      stays: expect.stringContaining(`messages this copy keeps under a handle, which may be from whoever had it before: ${JSON.stringify(handle)} in room ${JSON.stringify(ROOM)}`),
    })
    if (!result.ok) throw new Error(result.message)
    expect(result.stays).toContain("call forget with that room and no askedBy")
    expect(await forget(friends, living, { about: { room: ROOM }, askedBy: "lee" })).toMatchObject({ ok: false, status: "refused" })
    expect((await living.getRoom(ROOM))!.observations.map((o) => o.text)).toEqual(["earlier holder", "before my record"])
    expect((await dispatchTool(friends, "forget", { room: ROOM }, undefined, undefined, undefined, undefined, { store: living })).result).toMatchObject({ ok: true, observations: 2 })
    expect((await living.getRoom(ROOM))!.observations).toEqual([])
  })

  it.each(["everything", "one impression"])("keeps an earlier holder's handle-keyed evidence when forgetting %s", async (scope) => {
    const handle = "imessage-handle:+1shared"
    await say([{ type: "message", from: handle, text: "earlier holder", at: at(0) }])
    await friends.put("lee", person("lee", "Lee", { externalIds: [{ provider: "imessage-handle", externalId: "+1shared", linkedAt: at(1) }] }))
    const added = await correctImpression(friends, living, { about: { person: "lee" }, kind: "follow_up", text: "a guess", evidence: { room: ROOM, observationId: "o1" }, now: T0 })
    if (!added.ok || !("after" in added)) throw new Error("impression was not added")

    const result = await forget(friends, living, { about: { person: "lee" }, askedBy: "lee", ...(scope === "one impression" ? { impression: added.after.id } : {}) })
    expect(result).toMatchObject({ ok: true, observations: 0, stays: expect.stringContaining(handle) })
    expect((await living.getRoom(ROOM))!.observations.map((o) => o.text)).toEqual(["earlier holder"])
  })

  it("still passes on that evidence missing from this copy's log was forgotten", async () => {
    await say([{ type: "message", from: "imessage-handle:+1shared", text: "earlier holder", at: at(0) }])
    await friends.put("lee", person("lee", "Lee", { externalIds: [{ provider: "imessage-handle", externalId: "+1shared", linkedAt: at(1) }] }))
    const added = await correctImpression(friends, living, { about: { person: "lee" }, kind: "matters", text: "a guess", evidence: { room: ROOM, observationId: "elsewhere" }, now: T0 })
    if (!added.ok || !("after" in added)) throw new Error("impression was not added")
    const noted = vi.spyOn(living, "noteForgotten")
    const result = await forget(friends, living, { about: { person: "lee" }, impression: added.after.id })
    expect(noted).toHaveBeenCalledWith({ room: ROOM, observations: ["elsewhere"] })
    expect(result).toMatchObject({ ok: true, stays: "their friend record, notes and trust; messages behind these impressions that this copy's log no longer has, so their sender is unknown: 1, and other copies drop them too" })
  })

  it("reports when forgetting also removes evidence from an earlier known holder", async () => {
    const handle = "imessage-handle:+1shared"
    await friends.put("old", person("old", "Old", { externalIds: [{ provider: "imessage-handle", externalId: "+1shared", linkedAt: at(0) }] }))
    await say([{ type: "message", from: handle, text: "earlier holder", at: at(0) }])
    await friends.put("old", person("old", "Old", { externalIds: [] }))
    await friends.put("lee", person("lee", "Lee", { externalIds: [{ provider: "imessage-handle", externalId: "+1shared", linkedAt: at(1) }] }))
    expect(await correctImpression(friends, living, { about: { person: "lee" }, kind: "follow_up", text: "a guess", evidence: { room: ROOM, observationId: "o1" }, now: T0 })).toMatchObject({ ok: true })

    expect(await forget(friends, living, { about: { person: "lee" } })).toMatchObject({
      ok: true, observations: 1, stays: expect.stringContaining("other people's messages behind these impressions were removed too: 1"),
    })
  })
})

describe("keep_up", () => {
  it("flags drift against each person's own rhythm, lists due follow-ups, and what matters to them", async () => {
    const daily = Array.from({ length: 6 }, (_, i) => ({ type: "message" as const, from: "theo", text: "hey", at: days(i).toISOString() }))
    const weekly = Array.from({ length: 4 }, (_, i) => ({ type: "message" as const, from: "juno", text: "yo", at: days(i * 7).toISOString() }))
    await say([...daily, ...weekly, { type: "message", from: "pat", text: "once", at: T0.toISOString() }, { type: "message", from: "imessage-handle:+1x", text: "a", at: T0.toISOString() }])
    await say([1, 2, 3].map((d) => ({ type: "message" as const, from: "imessage-handle:+1x", text: "b", at: days(d).toISOString() })))
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "matters", text: "his recital", now: T0 })
    const due = newImpression({ about: { person: "theo" }, kind: "follow_up", text: "ask how the recital went", basis: "inferred", evidence: [], dueAt: days(20).toISOString(), now: days(20) })
    const limit = newImpression({ about: { person: "theo" }, kind: "limit", text: "no calls", basis: "stated", evidence: [], now: T0 })
    const later = newImpression({ about: { person: "theo" }, kind: "follow_up", text: "far off", basis: "inferred", evidence: [], dueAt: days(90).toISOString(), now: days(20) })
    const faded = { ...newImpression({ about: { person: "theo" }, kind: "follow_up" as const, text: "old", basis: "inferred" as const, evidence: [], now: T0 }), strength: 0.01 }
    const roomFollowUp = newImpression({ about: { room: ROOM }, kind: "follow_up", text: "share the photos", basis: "stated", evidence: [], now: days(20) })
    const unnamed = newImpression({ about: { room: "group:gone" }, kind: "follow_up", text: "x", basis: "stated", evidence: [], now: days(20) })
    const gonePerson = newImpression({ about: { person: "ghost" }, kind: "follow_up", text: "y", basis: "stated", evidence: [], now: days(20) })
    await living.updateImpressions({ person: "theo" }, (list) => [...list, due, later, faded, limit])
    await living.updateImpressions({ room: ROOM }, () => [roomFollowUp])
    await living.updateImpressions({ room: "group:gone" }, () => [unnamed])
    await living.updateImpressions({ person: "ghost" }, () => [gonePerson])

    const r = await keepUp(friends, living, { now: days(21) })
    expect(r.drifting.map((d) => [d.name, d.usualGapDays, d.silentDays])).toEqual([["Theo", 1, 16]])
    expect(r.drifting[0].matters[0].text).toBe("his recital")
    expect(r.drifting[0].limitIds).toEqual([limit.id])
    expect(r.followUps.find((f) => f.id === due.id)?.limitIds).toEqual([limit.id])
    expect(r.followUps.map((f) => f.name).slice(0, 1)).toEqual(["Theo"])
    expect(r.followUps.map((f) => f.name).sort()).toEqual(["Theo", "Weekend hikes", "ghost", "group:gone"])
    expect(r.text).toContain("Theo: quiet for 16 days (usually every 1). What matters to them: his recital.")
    expect(r.text).toContain(`Keep to limits ${limit.id}.`)
    expect(r.text).toContain(`Follow up with Theo by ${days(20).toISOString().slice(0, 10)}: ask how the recital went (impressionId ${due.id}; keep to limits ${limit.id})`)
    expect(r.text).toContain("When done, observe followed_up with the impressionId")

    const closed = await say([{ type: "followed_up", from: "agent", impressionId: due.id }, { type: "followed_up", from: "agent", impressionId: "i-none" }], days(21))
    expect(closed.closedFollowUps).toEqual([due.id])
    const again = await say([{ type: "followed_up", from: "agent", impressionId: due.id }], days(21))
    expect(again.closedFollowUps).toEqual([])
    expect((await keepUp(friends, living, { now: days(21) })).followUps.map((f) => f.text)).not.toContain("ask how the recital went")

    const weeks = await keepUp(friends, living, { now: days(50) })
    expect(weeks.drifting.map((d) => d.name).sort()).toEqual(["Juno", "Theo"])
  })

  it("lets a follow-up nobody closed leave three days after it was due, but keeps promises, and shows what left when asked (#1103)", async () => {
    const about = { person: "theo" }
    const make = (text: string, extra: Partial<Impression> = {}) =>
      ({ ...newImpression({ about, kind: "follow_up", text, basis: "inferred", evidence: [], now: T0 }), id: `i-${text.split(" ").at(-1)}`, ...extra })
    const old = Array.from({ length: 120 }, (_, i) => make(`ask how update ${i}`, { dueAt: days(1).toISOString() }))
    const open = [
      make("ask after lunch", { dueAt: days(4).toISOString() }),
      make("send the notes", { dueAt: days(1).toISOString(), saidBy: AGENT }),
      make("water the plants", { dueAt: days(1).toISOString(), saidBy: AGENT, everyDays: 14 }),
      make("ask about rehearsal", { dueAt: "2026-12-20T00:00:00.000Z", everyDays: 1 }),
      make("say hello"),
    ]
    const shut = [
      make("ask about dinner", { doneAt: days(2).toISOString() }),
      make("ask about auditions", { doneAt: days(2).toISOString(), overtakenBy: "o9" }),
      make("ring after nine", { doneAt: days(2).toISOString(), ruledOutBy: "i-late" }),
    ]
    await living.updateImpressions(about, () => [...old, ...open, ...shut])
    await living.updateImpressions({ room: ROOM }, () => [{ ...newImpression({ about: { room: ROOM }, kind: "limit", text: "no links this week", basis: "stated", evidence: [], now: T0, extra: { validUntil: days(3).toISOString() } }), id: "i-links" }])
    await living.updateImpressions({ room: "group:gone" }, () => [make("share the photos", { about: { room: "group:gone" }, doneAt: days(1).toISOString() })])

    // Due the day before yesterday still counts: the agent may have been away.
    expect((await keepUp(friends, living, { now: days(3), all: true })).followUps).toHaveLength(125)
    const now = days(4)
    const r = await keepUp(friends, living, { now })
    expect(r.followUps.map((f) => f.id).sort()).toEqual(open.map((f) => f.id).sort())
    expect(r.followUps.find((f) => f.id === "i-rehearsal")?.dueAt).toBe(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`)
    expect(r.followUps.find((f) => f.id === "i-plants")?.dueAt).toBe(days(1).toISOString())
    expect(r).not.toHaveProperty("closed")
    expect(r.text).toContain("120 follow-ups left this list in the last 30 days because their time went by; keep_up with closed and all true shows them.")
    expect(r.text.split("\n").length).toBeLessThan(10)

    const all = await keepUp(friends, living, { now, closed: true, all: true })
    expect(all.closed).toHaveLength(125)
    expect(all.closed!.slice(0, 1)).toEqual([{ id: "i-links", name: ROOM, text: "no links this week", closedAt: days(3).toISOString(), how: "ended", secret: true }])
    expect(Object.fromEntries(all.closed!.map((c) => [c.id, c.how]))).toMatchObject({ "i-dinner": "followed_up", "i-auditions": "overtaken", "i-nine": "ruled_out", "i-119": "lapsed", "i-photos": "followed_up" })
    expect(all.text).toContain(`  Theo, ${days(1).toISOString().slice(0, 10)}, its time went by: ask how update 0 (impressionId i-0)`)
    expect(all.text).toContain("limit over: no links this week. It no longer holds, but never let group:imessage;+;chat1 know there was one (limitId i-links)")

    // It is left out everywhere else too, dreaming keeps it to look up, and lets it go once it is long over.
    expect((await askImpressions(friends, living, { about, now }) as { summary: string }).summary).not.toContain("update 0")
    expect(await reflect(friends, living, { depth: "deep", now, proposals: [] })).toMatchObject({ letGo: 0 })
    expect(await reflect(friends, living, { depth: "deep", now: days(45), proposals: [] })).toMatchObject({ letGo: 127 })
    const later = await keepUp(friends, living, { now: days(45), closed: true })
    expect(later.closed).toEqual([])
    expect(later.text).toContain("Nothing closed in the last 30 days.")
  })

  it("lets a follow-up with no date leave 14 days after it was last heard of, and shows the 20 to act on first (#1103)", async () => {
    const about = { person: "theo" }
    const make = (id: string, now: Date, extra: Partial<Impression> = {}) =>
      ({ ...newImpression({ about, kind: "follow_up", text: `ask about ${id}`, basis: "stated", evidence: [], now }), id, ...extra })
    const ids = (list: { id: string }[]) => list.map((item) => item.id)
    await living.updateImpressions(about, () => [
      ...Array.from({ length: 30 }, (_, i) => make(`stale-${i}`, T0)),
      ...Array.from({ length: 21 }, (_, i) => make(`new-${i}`, new Date(days(10).getTime() + i * 60_000))),
      make("heard-again", T0, { lastConfirmedAt: days(12).toISOString() }),
      make("due", T0, { dueAt: days(14).toISOString() }),
      make("promise", T0, { saidBy: AGENT }),
      make("dated-promise", T0, { saidBy: AGENT, dueAt: days(15).toISOString() }),
    ])

    expect((await keepUp(friends, living, { now: new Date(days(14).getTime() - 1), all: true })).followUps).toHaveLength(55)
    const now = days(14)
    const r = await keepUp(friends, living, { now })
    expect(ids(r.followUps)).toEqual(["dated-promise", "promise", "due", "heard-again", ...Array.from({ length: 16 }, (_, i) => `new-${20 - i}`)])
    expect(r.moreFollowUps).toBe(5)
    expect(r.text).toContain("5 more follow-ups are open. Closing these brings up the next; keep_up with all true lists every one.")
    expect(r.text).toContain("30 follow-ups left this list in the last 30 days")
    expect(r.text).not.toContain("stale-")

    const closed = await keepUp(friends, living, { now, closed: true })
    expect(closed.closed).toHaveLength(20)
    expect(closed.closed![0]).toMatchObject({ id: "stale-0", closedAt: now.toISOString(), how: "lapsed" })
    expect(closed.moreClosed).toBe(10)
    expect(closed.text).toContain("10 more closed; keep_up with closed and all true lists every one.")

    const all = await keepUp(friends, living, { now, closed: true, all: true })
    expect([all.followUps.length, all.closed!.length]).toEqual([25, 30])
    expect(all).not.toHaveProperty("moreFollowUps")
    expect(all).not.toHaveProperty("moreClosed")
    expect(all.text).not.toContain(" more ")

    await living.updateImpressions(about, (list) => list.filter((item) => !["new-0", "new-1", "new-2", "new-3"].includes(item.id)))
    expect((await keepUp(friends, living, { now })).text).toContain("1 more follow-up is open.")
  })

  it("keeps places for each kind of follow-up, so promises never hide what is due (#1103)", async () => {
    const about = { person: "theo" }
    const make = (id: string, extra: Partial<Impression> = {}) => ({ ...newImpression({ about, kind: "follow_up", text: id, basis: "stated", evidence: [], now: T0 }), id, ...extra })
    const many = (id: string, count: number, extra: Partial<Impression> = {}) => Array.from({ length: count }, (_, i) => make(`${id}-${i}`, extra))
    const kinds = async () => (await keepUp(friends, living, { now: days(1) })).followUps.map((f) => f.id.split("-")[0])
    const dated = { dueAt: days(1).toISOString() }
    await living.updateImpressions(about, () => [...many("promise", 30, { saidBy: AGENT }), ...many("due", 30, dated), ...many("undated", 30)])
    expect(await kinds()).toEqual([...Array(8).fill("promise"), ...Array(7).fill("due"), ...Array(5).fill("undated")])
    await living.updateImpressions(about, () => [...many("promise", 30, { saidBy: AGENT }), make("due-0", dated)])
    expect(await kinds()).toEqual([...Array(19).fill("promise"), "due"])
  })

  it("keeps a follow-up with a start or an end until 14 days after it starts, or its end (#1103)", async () => {
    const about = { person: "theo" }
    const make = (id: string, extra: Partial<Impression>) => ({ ...newImpression({ about, kind: "follow_up", text: id, basis: "stated", evidence: [], now: T0 }), id, ...extra })
    await living.updateImpressions(about, () => [make("starts", { validFrom: days(20).toISOString() }), make("ends", { validUntil: days(40).toISOString() })])
    const open = async (n: number) => (await keepUp(friends, living, { now: days(n) })).followUps.map((f) => f.id)
    expect(await open(15)).toEqual(["ends"])
    expect((await open(21)).sort()).toEqual(["ends", "starts"])
    expect(await open(34)).toEqual(["ends"])
    expect((await keepUp(friends, living, { now: days(34), closed: true })).closed).toMatchObject([{ id: "starts", closedAt: days(34).toISOString(), how: "lapsed" }])
    expect(await open(40)).toEqual([])
    expect((await keepUp(friends, living, { now: days(40), closed: true })).closed).toMatchObject([{ id: "ends", closedAt: days(40).toISOString(), how: "lapsed" }, { id: "starts" }])
  })

  it("keeps a repeating follow-up that was just missed three days, then shows its next time (#1103)", async () => {
    const about = { person: "theo" }
    await living.updateImpressions(about, () => [newImpression({ about, kind: "follow_up", text: "ask how the review went", basis: "stated", evidence: [], now: T0, extra: { dueAt: "2026-12-21T00:00:00.000Z", everyDays: 7 } })])
    const due = async (n: number) => (await keepUp(friends, living, { now: days(n) })).followUps.map((f) => f.dueAt)
    expect(await due(4)).toEqual(["2026-12-21T00:00:00.000Z"])
    expect(await due(5)).toEqual([])
    expect(await due(7)).toEqual(["2026-12-28T00:00:00.000Z"])
  })

  it("says it in the singular when one left", async () => {
    await living.updateImpressions({ person: "theo" }, () => [newImpression({ about: { person: "theo" }, kind: "follow_up", text: "ask about the trip", basis: "inferred", evidence: [], dueAt: T0.toISOString(), now: T0 })])
    expect((await keepUp(friends, living, { now: days(5) })).text).toContain("1 follow-up left this list in the last 30 days because its time went by; keep_up with closed true shows it.")
  })

  it("says so when nobody has drifted", async () => {
    expect((await keepUp(friends, living)).text).toBe("Nobody has drifted and no follow-ups are due.")
  })
})

describe("time zones", () => {
  /** Someone in Los Angeles who writes from 8am to 10pm local (16:00-06:00 UTC) on several days. */
  const laDay = (day: number) => [8, 12, 18, 21].map((hour) => new Date(Date.UTC(2026, 11, 14 + day, hour + 8, 0)).toISOString())

  it("infers a zone from when someone writes, and gives their local time without guessing whether they are asleep", async () => {
    const times = [0, 1, 2, 3].flatMap(laDay)
    for (const time of times) await say([{ type: "message", from: "pat", text: "hi", at: time }], new Date(time))
    const rhythm = (await living.getRhythm("pat"))!
    expect(rhythm).toMatchObject({ timeZone: "Etc/GMT+8", timeZoneBasis: "inferred", messages: 16, activeDays: 5, timeZoneSource: "activity" })
    expect(JSON.parse(readFileSync(join(dir, "_rhythms", "pat.json"), "utf8")).timeZone).toBe("Etc/GMT+8")

    const night = await perceive(friends, living, { room: ROOM, now: new Date("2026-12-20T09:00:00Z") })
    expect(night.ok && night.members.find((m) => m.party === "pat")!.clock).toEqual({ timeZone: "Etc/GMT+8", localTime: "1:00am Sun", basis: "inferred" })
    expect(night.ok && night.text).toContain("Pat (stranger), 1:00am Sun (time zone guessed from activity)")
    expect(night.ok && night.text).not.toMatch(/asleep|awake|usually quiet/)
    expect(night.ok && night.room.clock).toMatchObject({ timeZone: "Etc/GMT+8" })

    // A stated zone wins, and an inference never overwrites it.
    await say([{ type: "reaction", from: "pat", reaction: "👍", replyTo: "o1", timeZone: "America/Los_Angeles" }])
    await say([{ type: "message", from: "pat", text: "late", at: laDay(5)[0] }])
    expect(await living.getRhythm("pat")).toMatchObject({ timeZone: "America/Los_Angeles", timeZoneBasis: "stated", timeZoneSource: "sense" })
    // The agent's own guess holds against activity until someone states otherwise.
    await living.updateRhythm("theo", () => ({ schemaVersion: 1, friendId: "theo", timeZone: "Europe/Dublin", timeZoneBasis: "inferred", timeZoneSource: "agent", quietHours: { start: 1, end: 9 }, quietHoursBasis: "inferred", quietHoursSource: "agent", activeHours: [9], utcHourCounts: new Array(24).fill(0), messages: 0, activeDays: 0, updatedAt: T0.toISOString() }) as PersonRhythm)
    for (const time of times) await say([{ type: "message", from: "theo", text: "hi", at: time }], new Date(time))
    expect(await living.getRhythm("theo")).toMatchObject({ timeZone: "Europe/Dublin", timeZoneSource: "agent", messages: 16 })
    // The quiet hours an older version saved are gone from the file once it is read.
    expect(readFileSync(join(dir, "_rhythms", "theo.json"), "utf8")).not.toMatch(/quietHours|activeHours/)
    // Messages from a handle, or a reaction with no zone, keep no rhythm.
    await say([{ type: "message", from: "imessage-handle:+1x", text: "a" }, { type: "reaction", from: "juno", reaction: "👍", replyTo: "o1" }])
    expect(existsSync(join(dir, "_rhythms", "juno.json"))).toBe(false)
  })

  it("guesses only with enough history, and handles every offset", () => {
    expect(inferTimeZone(emptyActivity())).toBeNull()
    const busy = { utcHourCounts: new Array(24).fill(1), messages: 24, activeDays: 5 }
    expect(inferTimeZone(busy)).toBeNull()
    const sleepsAt = (startUtc: number) => {
      const counts = new Array(24).fill(1)
      for (let h = 0; h < 6; h += 1) counts[(startUtc + h) % 24] = 0
      return { utcHourCounts: counts, messages: 18, activeDays: 3 }
    }
    expect(inferTimeZone(sleepsAt(0))).toBe("Etc/UTC") // sleeps 0-6 UTC: London in winter
    expect(inferTimeZone(sleepsAt(16))).toBe("Etc/GMT-8") // sleeps 16-22 UTC: UTC+8
    expect(inferTimeZone(sleepsAt(13))).toBe("Etc/GMT-11")
  })

  it("formats local time and knows zones", () => {
    expect(localTime(new Date("2026-12-20T16:02:00Z"), "America/Los_Angeles")).toBe("8:02am Sun")
    expect(localTime(new Date("2026-12-20T16:02:00Z"), "Asia/Kolkata")).toBe("9:32pm Sun")
    expect(isTimeZone("Europe/Dublin")).toBe(true)
    expect(describeClock(clockOf({ timeZone: "Etc/UTC", basis: "stated", now: T0 }))).toBe("4:00pm Sun")
    const later = noteActivity(noteActivity(null, "x", new Date(at(60)), T0), "x", new Date(at(0)), T0)
    expect(later.lastSeenAt).toBe(at(60))
    expect(later.activeDays).toBe(1)
  })
})

describe("rhythm and store", () => {
  it("parses and describes the dream rhythm", () => {
    expect(parseEvery("6h")).toBe(6)
    expect(parseEvery("1d")).toBe(24)
    expect(parseEvery("90m")).toBe(1.5)
    expect(parseEvery("OFF")).toBe(0)
    expect(parseEvery("0h")).toBeNull()
    expect(parseEvery("weekly")).toBeNull()
    expect(describeEvery(0)).toBe("off")
    expect(describeEvery(48)).toBe("2d")
    expect(describeEvery(6)).toBe("6h")
    expect(describeEvery(1.5)).toBe("90m")
    expect(nextDreamAt({ dreamEveryHours: 0 })).toBeUndefined()
    expect(nextDreamAt({ dreamEveryHours: 24 })).toBe(new Date(0).toISOString())
    expect(dreamDue({ dreamEveryHours: 24, lastDreamAt: T0.toISOString() }, days(0.5))).toBe(false)
    expect(dreamDue({ dreamEveryHours: 24, lastDreamAt: T0.toISOString() }, days(1))).toBe(true)
  })

  it("keeps state, serializes writes, removes emptied subjects and surfaces unreadable files", async () => {
    expect(await living.getState()).toEqual({ dreamEveryHours: 24 })
    await living.putState({ dreamEveryHours: 6, lastDreamAt: T0.toISOString() })
    expect(await living.getState()).toEqual({ dreamEveryHours: 6, lastDreamAt: T0.toISOString() })
    expect(subjectKey({ person: "a" })).toBe("person:a")
    expect(subjectKey({ room: "r" })).toBe("room:r")
    expect(await living.updateRoom("nope", () => null)).toBeNull()
    const one = newImpression({ about: { person: "a" }, kind: "trait", text: "t", basis: "inferred", evidence: [], now: T0 })
    await Promise.all([1, 2, 3].map((n) => living.updateImpressions({ person: "a" }, (list) => [...list, { ...one, id: `i${n}` }])))
    expect(await living.getImpressions({ person: "a" })).toHaveLength(3)
    await living.updateImpressions({ person: "a" }, () => [])
    expect(await living.listImpressions()).toEqual([])
    const failing = living.updateImpressions({ person: "b" }, () => {
      throw new Error("boom")
    })
    await expect(failing).rejects.toThrow("boom")
    expect(await living.updateImpressions({ person: "b" }, () => [one])).toHaveLength(1)
    await expect(living.updateRhythm("../escape", () => ({}) as never)).rejects.toThrow("cannot name a rhythm file")
    writeFileSync(join(dir, "_living", "state.jsonl"), "{not json")
    await expect(living.getState()).rejects.toThrow("could not read")
    writeFileSync(join(dir, "_impressions", "zz.txt"), "ignored")
    expect(await living.listImpressions()).toHaveLength(1)
  })
})

describe("MCP doors", () => {
  const call = (name: string, args: Record<string, unknown>) => dispatchTool(friends, name, args, undefined, undefined, undefined, undefined, { store: living })

  it("never takes a broken version or id as a request to forget everything or add a new impression", async () => {
    const person = "theo"
    const first = await correctImpression(friends, living, { about: { person }, kind: "limit", text: "no calls" })
    if (!first.ok || !("after" in first)) throw new Error("no limit")
    const { id, version } = first.after
    for (const [name, key] of [["forget", "impression"], ["correct", "replaces"]]) {
      for (const args of [{ version }, { [key]: "" }, { [key]: null }, { [key]: id, version: 42 }, { [key]: id, version: "" }]) {
        expect(await call(name, { person, text: "no texts", ...args })).toMatchObject({ isError: true, result: { status: "invalid" } })
      }
    }
    expect(await call("correct", { person, text: "Europe/Dublin", kind: "time_zone", replaces: id, version })).toMatchObject({ isError: true, result: { status: "invalid" } })
    expect(await call("impressions", { person })).toMatchObject({ result: { impressions: [{ id, version, text: "no calls" }] } })
  })

  it("observes, perceives, asks, corrects, forgets and keeps up through the server's dispatch", async () => {
    const observed = await call("observe", {
      room: ROOM,
      roomName: "Weekend hikes",
      roomKind: "group",
      events: JSON.stringify([{ type: "message", from: "theo", to: ["agent"], text: "ty!" }]),
    })
    expect(observed).toMatchObject({ isError: false, result: { recorded: ["o1"] } })
    expect((await call("observe", { room: ROOM, roomKind: "huddle", events: [] })).result).toMatchObject({ status: "invalid", message: "roomKind must be group or direct" })
    expect((await call("observe", { room: ROOM, events: [] })).isError).toBe(true)
    expect((await call("observe", { room: ROOM, events: "not json" })).isError).toBe(true)
    expect((await call("correct", { person: "theo", text: "x", evidence: "not json" })).result).toMatchObject({ status: "invalid" })
    expect((await call("perceive", { room: ROOM, self: "Slugger" })).result).toMatchObject({ ok: true, now: { yourTurn: true } })
    const corrected = await call("correct", { person: "theo", text: "likes thanks", kind: "preference", askedBy: "theo", evidence: JSON.stringify({ room: ROOM, observationId: "o1" }) })
    expect(corrected).toMatchObject({ isError: false, result: { status: "added" } })
    expect((await call("correct", { person: "theo", text: "x", evidence: { room: 1 } })).result).toMatchObject({ status: "invalid" })
    expect((await call("correct", { person: "theo", room: ROOM, text: "x" })).result).toMatchObject({ status: "invalid" })
    expect((await call("impressions", { person: "theo", askedBy: "theo" })).result).toMatchObject({ ok: true, impressions: [{ text: "likes thanks" }] })
    expect((await call("impressions", {})).isError).toBe(true)
    expect((await call("impressions", { room: ROOM })).result).toMatchObject({ ok: true })
    expect((await call("forget", { person: "theo" })).result).toMatchObject({ ok: true, impressions: 1 })
    expect((await call("forget", {})).isError).toBe(true)
    expect((await call("keep_up", {})).result).toMatchObject({ ok: true })
    for (let i = 0; i < 21; i++) await call("correct", { person: "theo", kind: "follow_up", text: `ask about trip ${i}` })
    expect((await call("keep_up", {})).result).toMatchObject({ followUps: { length: 20 }, moreFollowUps: 1 })
    const everyOne = (await call("keep_up", { all: true })).result
    expect(everyOne).toMatchObject({ followUps: { length: 21 } })
    expect(everyOne).not.toHaveProperty("moreFollowUps")
  })
})
