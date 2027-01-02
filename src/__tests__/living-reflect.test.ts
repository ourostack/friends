import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtempSync, readdirSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { PassThrough } from "stream"

import { FileLivingStore, askImpressions, keepUp, perceive, reflect, parseProposals, correctImpression, forget, strengthAt } from "../index"
import { observe } from "./_told"
import type { FriendRecord, FriendStore, Impression, ObserveEvent, Think, ThinkRequest } from "../index"
import { newImpression } from "../living/impressions"
import { dispatchTool } from "../mcp/dispatch"
import { createFriendsMcpServer } from "../mcp/server"

// Ids read as o1, o2 here; living-copies.test.ts has the real ones.
vi.mock("../living/observation-id", () => import("./_numbered-observations"))

const T0 = new Date("2026-12-20T16:00:00.000Z")
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000).toISOString()
const days = (n: number) => new Date(T0.getTime() + n * 86_400_000)
const ROOM = "group:imessage;+;chat1"

class MemoryStore implements FriendStore {
  readonly records = new Map<string, FriendRecord>()
  constructor(initial: FriendRecord[]) {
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
  async findByExternalId() {
    return null
  }
  async listAll() {
    return [...this.records.values()]
  }
}

const person = (id: string, name: string, trustLevel: FriendRecord["trustLevel"] = "friend"): FriendRecord => ({
  id,
  name,
  trustLevel,
  externalIds: [],
  tenantMemberships: [],
  toolPreferences: {},
  notes: {},
  totalTokens: 0,
  createdAt: T0.toISOString(),
  updatedAt: T0.toISOString(),
  schemaVersion: 1,
})

let dir: string
let living: FileLivingStore
let friends: MemoryStore

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "friends-reflect-"))
  living = new FileLivingStore(dir)
  friends = new MemoryStore([person("theo", "Theo", "family"), person("juno", "Juno")])
  await say([
    { type: "message", from: "theo", text: "I'm auditioning for a play on Friday", at: at(0) },
    { type: "message", from: "juno", text: "Theo always overprepares lol", at: at(1) },
    { type: "message", from: "agent", messageId: "a1", text: "good luck!! 🎉🎉", at: at(2) },
    { type: "message", from: "theo", replyTo: "a1", text: "no emojis please", at: at(3) },
  ])
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function say(events: ObserveEvent[], now = T0) {
  const r = await observe(friends, living, { room: { id: ROOM, name: "Weekend hikes" }, events, now })
  if (!r.ok) throw new Error(r.message)
}

/** A model lane that answers with the given proposals and remembers what it was asked. */
function lane(answer: unknown[] | string) {
  const asked: ThinkRequest[] = []
  const think: Think = async (request) => {
    asked.push(request)
    return typeof answer === "string" ? answer : `Here's what I'd remember:\n${JSON.stringify(answer)}\nThat's all.`
  }
  return { think, asked }
}

const ev = (observationId: string) => [{ room: ROOM, observationId }]

describe("limits end with the event the person named (#1027)", () => {
  const text = "No progress updates before the first draft arrives"
  const endsWhen = "the first draft arrives"

  it("saves and shows an event ending through correct's MCP door, without guessing a date", async () => {
    const r = await dispatchTool(friends, "correct", { person: "theo", text, endsWhen, askedBy: "theo", secret: false }, undefined, undefined, undefined, undefined, { store: living })
    expect(r.isError).toBeFalsy()
    expect(r.result).toMatchObject({ after: { kind: "limit", endsWhen }, saved: expect.stringContaining(endsWhen) })
    const shown = await askImpressions(friends, living, { about: { person: "theo" } })
    expect(shown).toMatchObject({ impressions: [{ kind: "limit", endsWhen }] })
    const [saved] = await living.getImpressions({ person: "theo" })
    expect(saved).not.toHaveProperty("validUntil")
    for (const value of ["", "   ", 7, null]) {
      const invalid = await dispatchTool(friends, "correct", { person: "theo", text, endsWhen: value }, undefined, undefined, undefined, undefined, { store: living })
      expect(invalid).toMatchObject({ isError: true, result: { status: "invalid" } })
    }
    expect(await correctImpression(friends, living, { about: { person: "theo" }, kind: "preference", text, endsWhen })).toMatchObject({ ok: false, status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "theo" }, kind: "time_zone", text: "Europe/Dublin", endsWhen })).toMatchObject({ ok: false, status: "invalid" })
    const roomLimit = await correctImpression(friends, living, { about: { room: ROOM }, kind: "limit", text, endsWhen, askedBy: "theo", secret: false, now: T0 })
    if (!roomLimit.ok || !("after" in roomLimit)) throw new Error(JSON.stringify(roomLimit))
    expect(await perceive(friends, living, { room: ROOM, now: T0 })).toMatchObject({
      roomImpressions: expect.arrayContaining([expect.objectContaining({ id: roomLimit.after.id, kind: "limit", text, endsWhen })]),
    })
  })

  it("requires a matched event and real later evidence, and cites the agent's delivered draft", async () => {
    const result = await correctImpression(friends, living, { about: { person: "theo" }, kind: "limit", text, endsWhen, askedBy: "theo", secret: false, until: days(3).toISOString(), now: T0 })
    if (!result.ok || !("after" in result)) throw new Error(JSON.stringify(result))
    const id = result.after.id
    const lasting = await correctImpression(friends, living, { about: { person: "theo" }, kind: "limit", text: "No calls", askedBy: "theo", now: T0 })
    if (!lasting.ok || !("after" in lasting)) throw new Error(JSON.stringify(lasting))
    await say([
      { type: "message", from: "agent", text: "First draft: here is the complete proposal.", at: at(20) },
      { type: "message", from: "theo", text: "The draft may arrive tomorrow", at: at(30) },
    ])
    const pass = (evidence: ReturnType<typeof ev>, met?: string) => reflect(friends, living, { room: ROOM, now: new Date(at(25)), proposals: [{ op: "end", impressions: [id, lasting.after.id], evidence, ...(met === undefined ? {} : { met }) }] })
    for (const [evidence, met] of [[ev("o5"), undefined], [ev("o5"), "another event"], [ev("o1"), endsWhen], [ev("o6"), endsWhen], [ev("missing"), endsWhen]] as const) {
      expect(await pass(evidence, met)).toMatchObject({ applied: { ended: 0 } })
      expect((await living.getImpressions({ person: "theo" })).find((i) => i.id === id)).not.toHaveProperty("over")
    }
    expect(await pass(ev("o5"), endsWhen)).toMatchObject({ applied: { ended: 1 } })
    const ended = (await living.getImpressions({ person: "theo" })).find((i) => i.id === id)!
    expect(ended).toMatchObject({ over: at(20), validUntil: at(20), evidence: [{ room: ROOM, observationId: "o5", at: at(20), quote: "First draft: here is the complete proposal." }] })
    expect((await keepUp(friends, living, { now: new Date(at(25)), closed: true })).closed).toEqual([expect.objectContaining({ id, how: "ended", closedAt: at(20) })])
    expect((await askImpressions(friends, living, { about: { person: "theo" }, now: new Date(at(25)) }))).toMatchObject({ impressions: [expect.objectContaining({ text: "No calls" })] })
  })

  it("keeps event endings in the person's words and separate from guessed deadlines", async () => {
    await say([{ type: "message", from: "theo", text, at: at(10) }])
    const proposal = { op: "add", about: { person: "theo" }, kind: "limit", text, endsWhen, secret: false, until: days(3).toISOString(), evidence: ev("o5") }
    expect(await reflect(friends, living, { room: ROOM, now: days(1), proposals: [{ ...proposal, endsWhen: "the test passes" }] })).toMatchObject({ applied: { added: 0 }, rejected: [expect.objectContaining({ reason: expect.stringContaining("endsWhen") })] })
    expect(await reflect(friends, living, { room: ROOM, now: days(1), proposals: [proposal] })).toMatchObject({ applied: { added: 1 }, rejected: [] })
    const [saved] = await living.getImpressions({ person: "theo" })
    expect(saved).toMatchObject({ endsWhen, validUntil: days(3).toISOString() })
    const { asked, think } = lane([])
    await reflect(friends, living, { room: ROOM, now: days(1) }, think)
    expect(asked[0].prompt).toContain(`ends when ${JSON.stringify(endsWhen)}`)
    // The event is still unresolved: the model made no completion proposal.
    expect((await living.getImpressions({ person: "theo" }))[0]).not.toHaveProperty("over")
  })

  it.each([5, 30])("keeps the earlier ending when the date is minute %i and delivery is minute 20", async (minute) => {
    const result = await correctImpression(friends, living, { about: { person: "theo" }, kind: "limit", text, endsWhen, askedBy: "theo", secret: false, until: at(minute), now: T0 })
    if (!result.ok || !("after" in result)) throw new Error(JSON.stringify(result))
    await say([{ type: "message", from: "agent", text: "First draft: the complete proposal.", at: at(20) }])
    expect(await reflect(friends, living, { room: ROOM, now: new Date(at(25)), proposals: [{ op: "end", impressions: [result.after.id], met: endsWhen, evidence: ev("o5") }] })).toMatchObject({ applied: { ended: 1 }, rejected: [] })
    const closedAt = at(Math.min(minute, 20))
    const [saved] = await living.getImpressions({ person: "theo" })
    expect(saved).toMatchObject({ validUntil: closedAt, over: closedAt, evidence: [{ observationId: "o5", at: at(20) }] })
    expect((await keepUp(friends, living, { now: new Date(at(25)), closed: true })).closed).toEqual([expect.objectContaining({ id: result.after.id, closedAt })])
  })

  it("revisits a missed draft on the deep pass and does not revive its original restriction", async () => {
    await say([{ type: "message", from: "theo", text, at: at(10) }])
    const proposal = { op: "add", about: { person: "theo" }, kind: "limit", text, endsWhen, secret: false, evidence: ev("o5") }
    await reflect(friends, living, { room: ROOM, now: new Date(at(15)), proposals: [proposal] })
    const [saved] = await living.getImpressions({ person: "theo" })
    await say([{ type: "message", from: "agent", text: "First draft: the complete proposal.", at: at(20) }])
    await reflect(friends, living, { room: ROOM, now: new Date(at(25)) }, lane([]).think)
    const { asked, think } = lane([{ op: "end", impressions: [saved.id], met: endsWhen, evidence: ev("o6") }])
    expect(await reflect(friends, living, { depth: "deep", now: new Date(at(30)) }, think)).toMatchObject({ applied: { ended: 1 }, rejected: [] })
    expect(asked[0].prompt.split("# Previously reflected observations")[1]).toContain("First draft: the complete proposal.")
    await reflect(friends, living, { room: ROOM, now: new Date(at(35)), proposals: [proposal] })
    expect((await askImpressions(friends, living, { about: { person: "theo" }, now: new Date(at(35)) }))).toMatchObject({ impressions: [] })
  })

  it("uses the newly stated ending, including removing it, and versions changed endings", async () => {
    const input = { about: { person: "theo" }, kind: "limit" as const, text, askedBy: "theo", secret: false, now: T0 }
    const first = await correctImpression(friends, living, { ...input, endsWhen })
    if (!first.ok || !("after" in first)) throw new Error(JSON.stringify(first))
    const next = await correctImpression(friends, living, { ...input, endsWhen: "the review is done", now: new Date(at(10)) })
    if (!next.ok || !("after" in next)) throw new Error(JSON.stringify(next))
    expect(next.after).toMatchObject({ endsWhen: "the review is done" })
    expect(next.after.version).not.toBe(first.after.version)
    await correctImpression(friends, living, { ...input, now: new Date(at(20)) })
    expect((await living.getImpressions(input.about))[0]).not.toHaveProperty("endsWhen")
    const repaired = await correctImpression(friends, living, { ...input, replaces: first.after.id, kind: "preference", text: "Let me know your plan", now: new Date(at(30)) })
    expect(repaired).toMatchObject({ ok: true, after: { kind: "preference" } })
    expect((await living.getImpressions(input.about))[0]).not.toHaveProperty("endsWhen")
  })

  it("rejects malformed event fields and event endings on other kinds without changing them", async () => {
    await say([{ type: "message", from: "theo", text, at: at(10) }])
    const proposal = { op: "add", about: { person: "theo" }, kind: "limit", text, evidence: ev("o5") }
    for (const change of [{ endsWhen: "" }, { endsWhen: 7 }, { kind: "preference", endsWhen }]) {
      expect(await reflect(friends, living, { room: ROOM, now: new Date(at(15)), proposals: [{ ...proposal, ...change }] })).toMatchObject({ applied: { added: 0 }, rejected: [expect.objectContaining({ reason: expect.stringContaining("endsWhen") })] })
    }
    const preference = await correctImpression(friends, living, { about: { person: "theo" }, kind: "preference", text: "Tell me the rough plan", now: T0 })
    if (!preference.ok || !("after" in preference)) throw new Error(JSON.stringify(preference))
    expect(await correctImpression(friends, living, { about: { person: "theo" }, replaces: preference.after.id, text: "Tell me the rough plan", endsWhen, now: new Date(at(15)) })).toMatchObject({ ok: false, status: "invalid", message: expect.stringContaining("only for a limit") })
    for (const met of ["", 7, endsWhen]) {
      const result = await reflect(friends, living, { room: ROOM, now: new Date(at(15)), proposals: [{ op: "end", impressions: [preference.after.id], met, evidence: ev("o5") }] })
      expect(result).toMatchObject({ applied: { ended: 0 }, rejected: [expect.objectContaining({ reason: expect.stringContaining("met") })] })
    }
    expect((await living.getImpressions({ person: "theo" }))[0]).toMatchObject({ kind: "preference", text: "Tell me the rough plan" })
  })

  it("changes an event on newer reflection evidence and keeps different endings from the same words distinct", async () => {
    const words = "No progress updates before the first draft arrives or the review is done"
    const other = "the review is done"
    const about = { person: "theo" }
    await say([{ type: "message", from: "theo", text: words, at: at(10) }])
    const proposal = { op: "add", about, kind: "limit", text: words, endsWhen, secret: false, evidence: ev("o5") }
    await reflect(friends, living, { room: ROOM, now: new Date(at(15)), proposals: [proposal] })
    const [first] = await living.getImpressions(about)
    await say([{ type: "message", from: "theo", text: words, at: at(20) }])
    await reflect(friends, living, { room: ROOM, now: new Date(at(25)), proposals: [{ ...proposal, endsWhen: other, evidence: ev("o6") }] })
    expect(await living.getImpressions(about)).toMatchObject([{ id: first.id, endsWhen: other }])
    await say([{ type: "message", from: "theo", text: words, at: at(30) }])
    await reflect(friends, living, { room: ROOM, now: new Date(at(35)), proposals: [{ ...proposal, endsWhen: undefined, evidence: ev("o7") }] })
    expect((await living.getImpressions(about))[0]).not.toHaveProperty("endsWhen")
    await reflect(friends, living, { room: ROOM, now: new Date(at(35)), proposals: [{ ...proposal, evidence: ev("o7") }] })
    const separate = await living.getImpressions(about)
    expect(separate).toHaveLength(2)
    expect(separate.find((item) => item.id !== first.id)).toMatchObject({ endsWhen })
  })
})

describe("quick pass", () => {
  it("keeps an agent's follow-up as a plan, including when the same speaker confirms it", async () => {
    const about = { person: "theo" }
    const proposal = { op: "add", about, kind: "follow_up", text: "Ask how the trip went", evidence: ev("o1") }
    await reflect(friends, living, { room: ROOM, now: T0, proposals: [proposal] })
    let item = (await living.getImpressions(about)).find((i) => i.text === proposal.text)!
    expect(item.basis).toBe("inferred")
    await reflect(friends, living, { room: ROOM, now: T0, proposals: [{ op: "confirm", impression: item.id, evidence: ev("o4") }] })
    item = (await living.getImpressions(about)).find((i) => i.id === item.id)!
    expect(item.basis).toBe("inferred")
    const asked = await askImpressions(friends, living, { about, now: T0 })
    expect(asked.ok && asked.summary).not.toContain("said outright: Ask how the trip went")
    const picture = await perceive(friends, living, { room: ROOM, now: T0 })
    expect(picture.ok && picture.text).not.toContain("said outright: Ask how the trip went")
  })

  it("reads the room that went quiet with the cheap lane, and applies checked proposals", async () => {
    const { think, asked } = lane([
      { op: "add", about: { person: "theo" }, kind: "follow_up", text: "ask how the audition went", evidence: ev("o1"), dueAt: "2026-12-26" },
      { op: "add", about: { person: "theo" }, kind: "trait", text: "overprepares", evidence: ev("o2") },
      { op: "add", about: { person: "theo" }, kind: "preference", text: "no emojis", evidence: ev("o4") },
      { op: "add", about: { room: ROOM }, kind: "norm", text: "playful teasing is normal here", evidence: ev("o2") },
    ])
    const r = await reflect(friends, living, { room: ROOM, now: T0 }, think)
    expect(r).toMatchObject({ ok: true, status: "reflected", depth: "quick", room: ROOM, applied: { added: 4 }, rejected: [] })
    expect(asked[0]).toMatchObject({ depth: "quick", maxTokens: 32_000 })
    expect(asked[0].prompt).toContain('Theo = "theo"')
    expect(asked[0].prompt).toContain('o4 2026-12-20T16:03:00.000Z Theo (reply to a1): "no emojis please" [style_request]')
    expect(asked[0].prompt).toContain("o3 2026-12-20T16:02:00.000Z you")
    expect(asked[0].system).not.toContain("deep pass")

    const theo = await living.getImpressions({ person: "theo" })
    const byText = (text: string) => theo.find((i) => i.text === text)!
    // What Theo said himself is said outright; what Juno said about him is an inference.
    expect(byText("no emojis")).toMatchObject({ basis: "stated", evidence: [{ quote: "no emojis please" }] })
    expect(byText("overprepares")).toMatchObject({ basis: "inferred" })
    expect(byText("ask how the audition went")).toMatchObject({ kind: "follow_up", dueAt: "2026-12-26T00:00:00.000Z" })
    expect((await living.getRoom(ROOM))!.lastReflectedAt).toBe(at(3))

    expect(await reflect(friends, living, { room: ROOM, now: T0 }, think)).toEqual({ ok: true, status: "nothing_new", depth: "quick", room: ROOM })
  })

  it("applies proposals to a room with nothing new", async () => {
    const pass = (...proposals: unknown[]) => reflect(friends, living, { room: ROOM, depth: "quick", now: T0, proposals })
    await pass({ op: "add", about: { person: "theo" }, kind: "limit", text: "no emojis please", evidence: ev("o4") })
    await living.updateRoom(ROOM, (room) => room && { ...room, lastReflectedAt: at(3) })
    const [limit] = await living.getImpressions({ person: "theo" })
    expect(await pass({ op: "mark", impression: limit.id, secret: false }, { op: "drop", impression: "i-gone" })).toMatchObject({ status: "reflected", applied: { marked: 1 }, rejected: [{ index: 1 }] })
    expect(await living.getImpressions({ person: "theo" })).toMatchObject([{ secret: false }])
  })

  it("with no room, reads every room that has new observations, on the cheap lane", async () => {
    const OTHER = "dm:juno"
    await observe(friends, living, { room: { id: OTHER, kind: "direct" }, events: [{ type: "message", from: "juno", text: "back from Dublin!", at: at(5) }], now: T0 })
    const { think, asked } = lane([{ op: "add", about: { person: "juno" }, kind: "follow_up", text: "ask about Dublin", evidence: [{ room: OTHER, observationId: "o1" }] }])
    const r = await reflect(friends, living, { depth: "quick", now: T0 }, think)
    expect(r).toMatchObject({ ok: true, status: "reflected", depth: "quick", applied: { added: 1 } })
    expect(r).not.toHaveProperty("room")
    expect(asked[0]).toMatchObject({ depth: "quick", maxTokens: 32_000 })
    expect(asked[0].prompt).toContain(`## Room ${JSON.stringify(ROOM)}`)
    expect(asked[0].prompt).toContain(`## Room ${JSON.stringify(OTHER)}`)
    expect((await living.getRoom(OTHER))!.lastReflectedAt).toBe(at(5))
    expect(await reflect(friends, living, { depth: "quick", now: T0 }, think)).toEqual({ ok: true, status: "nothing_new", depth: "quick" })
  })

  it("strengthens what it already thought, and fades what new observations contradict", async () => {
    const old = newImpression({ about: { person: "theo" }, kind: "trait", text: "Overprepares", basis: "inferred", evidence: [], now: T0 })
    const wrong = newImpression({ about: { person: "theo" }, kind: "preference", text: "loves emojis", basis: "inferred", evidence: [], now: T0 })
    await living.updateImpressions({ person: "theo" }, () => [old, wrong])
    const norm = newImpression({ about: { room: ROOM }, kind: "norm", text: "teasing is fine", basis: "inferred", evidence: [], now: T0 })
    await living.updateImpressions({ room: ROOM }, () => [norm])
    const { think, asked } = lane([
      { op: "confirm", impression: norm.id, evidence: ev("o2") },
      { op: "add", about: { person: "theo" }, kind: "trait", text: "overprepares", evidence: ev("o2") },
      { op: "contradict", impression: wrong.id, evidence: ev("o4") },
      { op: "confirm", impression: old.id, evidence: ev("o1") },
    ])
    const r = await reflect(friends, living, { room: ROOM, now: T0 }, think)
    expect(r).toMatchObject({ applied: { added: 1, contradicted: 1, confirmed: 2 } })
    expect(await living.getImpressions({ room: ROOM })).toEqual([expect.objectContaining({ basis: "inferred", confirmations: 1 })])
    expect(asked[0].prompt).toContain(`${wrong.id} about person "theo" (Theo): preference, inferred, strength 0.30: loves emojis`)
    const after = await living.getImpressions({ person: "theo" })
    expect(after).toHaveLength(2)
    const kept = after.find((i) => i.id === old.id)!
    expect(kept.confirmations).toBe(2)
    expect(kept.basis).toBe("stated") // the second confirmation was Theo himself speaking
    expect(kept.evidence.map((e) => e.observationId)).toEqual(["o2", "o1"])
    expect(strengthAt(after.find((i) => i.id === wrong.id)!, T0)).toBeCloseTo(0.12)
  })

  it("rejects proposals it cannot check, and says why", async () => {
    const stated = newImpression({ about: { person: "theo" }, kind: "preference", text: "short replies", basis: "stated", evidence: [], now: T0 })
    await living.updateImpressions({ person: "theo" }, () => [stated])
    const { think } = lane([
      { op: "add", about: { person: "zed" }, kind: "trait", text: "x", evidence: ev("o1") },
      { op: "add", about: { room: "group:nowhere" }, kind: "norm", text: "x", evidence: ev("o1") },
      { op: "add", about: {}, kind: "trait", text: "x", evidence: ev("o1") },
      { op: "add", about: { person: "theo" }, kind: "health", text: "x", evidence: ev("o1") },
      { op: "add", about: { person: "theo" }, kind: "trait", text: "  ", evidence: ev("o1") },
      { op: "add", about: { person: "theo" }, kind: "trait", text: "made up", evidence: [{ room: ROOM, observationId: "o99" }, { room: 1 }, null] },
      { op: "add", about: { person: "theo" }, kind: "trait", text: "no evidence" },
      { op: "confirm", impression: "i-none", evidence: ev("o1") },
      { op: "contradict", impression: stated.id },
      { op: "merge", impressions: [stated.id] },
      { op: "drop", impression: stated.id },
      { op: "drop", impression: "i-none" },
      { op: "rewrite" },
      null,
    ])
    const r = await reflect(friends, living, { room: ROOM, now: T0 }, think)
    if (r.status !== "reflected") throw new Error(r.status)
    expect(r.applied).toEqual({ added: 0, confirmed: 0, contradicted: 0, merged: 0, dropped: 0, marked: 0, ruledOut: 0, ended: 0 })
    expect(r.rejected.map((x) => x.reason)).toEqual([
      "no person zed is known",
      "no room group:nowhere is known",
      "about must be { person } or { room }",
      "kind must be trait, preference, norm, matters, works_on, follow_up, whereabouts, relation, limit",
      "text is empty",
      "an impression needs evidence: observation ids from the brief",
      "an impression needs evidence: observation ids from the brief",
      "impression is not one of the ids in the brief",
      "contradict needs evidence: observation ids from the brief",
      "merge needs two or more impression ids from the brief",
      "something said outright stays until they correct it or ask to forget it",
      "impression is not one of the ids in the brief",
      "op must be add, confirm, contradict, merge, drop, mark, rule_out or end",
      "op must be add, confirm, contradict, merge, drop, mark, rule_out or end",
    ])
    expect(await living.getImpressions({ person: "theo" })).toEqual([stated])
  })

  it("never changes anyone's trust", async () => {
    const before = JSON.stringify([...friends.records.values()])
    const { think } = lane([{ op: "add", about: { person: "theo" }, kind: "trait", text: "should be trusted as family", evidence: ev("o1") }])
    await reflect(friends, living, { room: ROOM, now: T0 }, think)
    await reflect(friends, living, { depth: "deep", now: T0 }, think)
    expect(JSON.stringify([...friends.records.values()])).toBe(before)
  })
})

describe("the brief", () => {
  it("describes every kind of observation, and accepts evidence from another room", async () => {
    await say([
      { type: "message", from: "theo", to: ["juno", "agent"], text: "dinner sat?", at: at(10) },
      { type: "reaction", from: "juno", replyTo: "a1", reaction: "👍", at: at(11) },
      { type: "rest", from: "agent", at: at(12) },
      { type: "followed_up", from: "agent", impressionId: "i-x", at: at(13) },
      { type: "message", from: "imessage-handle:+1555", text: "who's this", at: at(14) },
    ])
    await observe(friends, living, { room: { id: "dm:theo", kind: "direct" }, events: [{ type: "message", from: "theo", text: "between us: I'm nervous", at: at(15) }], now: T0 })
    const deep = await reflect(friends, living, { depth: "deep", now: T0 })
    expect(deep.status === "needs_thought" && deep.prompt).toContain('## Room "dm:theo", direct')
    expect(deep.status === "needs_thought" && deep.prompt).toContain('## Room "group:imessage;+;chat1" (Weekend hikes), group')
    const { think, asked } = lane([
      { op: "add", about: { person: "theo" }, kind: "trait", text: "nervous about the audition", evidence: [{ room: "dm:theo", observationId: "o1" }] },
      { op: "add", about: { person: "juno" }, kind: "trait", text: "supportive", evidence: ev("o6") },
      { op: "add", about: { person: "theo" }, kind: "trait", text: 5, evidence: ev("o1") },
      { op: "confirm", impression: 5 },
      { op: "drop", impression: ["x"] },
      { op: "merge", impressions: "x" },
    ])
    const r = await reflect(friends, living, { room: ROOM, now: T0 }, think)
    expect(r).toMatchObject({ applied: { added: 2 } })
    const prompt = asked[0].prompt
    expect(prompt).toContain('o5 2026-12-20T16:10:00.000Z Theo to Juno, you: "dinner sat?"')
    expect(prompt).toContain("o6 2026-12-20T16:11:00.000Z Juno reacted 👍 (reply to a1)")
    expect(prompt).toContain("o7 2026-12-20T16:12:00.000Z you chose to stay quiet")
    expect(prompt).toContain("o8 2026-12-20T16:13:00.000Z you followed up on i-x")
    expect(prompt).toContain('o9 2026-12-20T16:14:00.000Z imessage-handle:+1555: "who\'s this"')
    const juno = await living.getImpressions({ person: "juno" })
    expect(juno[0].evidence[0]).toEqual({ room: ROOM, observationId: "o6", at: at(11) })
  })
})

describe("thinking it through yourself", () => {
  it("hands back the brief when no model is wired, then takes the agent's own proposals", async () => {
    const brief = await reflect(friends, living, { room: ROOM, now: T0 })
    expect(brief).toMatchObject({ ok: true, status: "needs_thought", depth: "quick" })
    if (brief.status !== "needs_thought") throw new Error(brief.status)
    expect(brief.prompt).toContain("I'm auditioning for a play")
    expect(brief.next).toContain(`room "${ROOM}" and depth "quick" and proposals`)
    expect((await living.getRoom(ROOM))!.lastReflectedAt).toBeUndefined()

    const answer = JSON.stringify([{ op: "add", about: { person: "theo" }, kind: "matters", text: "the audition", evidence: ev("o1") }])
    expect(await reflect(friends, living, { room: ROOM, proposals: answer, now: T0 })).toMatchObject({ status: "reflected", applied: { added: 1 } })
    const deep = await reflect(friends, living, { depth: "deep", now: T0 })
    expect(deep.status === "needs_thought" && deep.next).toContain('with depth "deep" and proposals')
  })

  it("hands back the brief when the model's answer is cut off or isn't an array, and learns nothing from it", async () => {
    const cut = '[{"op":"add","about":{"person":"theo"},"kind":"matters","text":"the audition","evidence":[{"room":"r","observationId":"o1"}]},{"op":"add","ab'
    for (const answer of [cut, "Nothing worth remembering.", null]) {
      const r = await reflect(friends, living, { room: ROOM, now: T0 }, async () => answer)
      expect(r).toMatchObject({ ok: true, status: "needs_thought", depth: "quick" })
      if (r.status !== "needs_thought") throw new Error(r.status)
      expect(r.prompt).toContain("I'm auditioning for a play")
      expect(r.next).toContain("The model's answer was cut off or wasn't a JSON array, so nothing was changed.")
    }
    expect((await living.getRoom(ROOM))!.lastReflectedAt).toBeUndefined()
    expect(await living.listImpressions()).toEqual([])
  })

  it("refuses what it cannot read", async () => {
    expect(await reflect(friends, living, { room: ROOM, proposals: "I think Theo is nice" })).toMatchObject({ status: "invalid" })
    expect(await reflect(friends, living, { room: ROOM, proposals: "[not json]" })).toMatchObject({ status: "invalid" })
    expect(await reflect(friends, living, { room: ROOM, depth: "medium" as never })).toMatchObject({ status: "invalid", message: "depth must be quick or deep" })
    expect(await reflect(friends, living, { room: " ", depth: "quick" })).toMatchObject({ status: "invalid" })
    expect(await reflect(friends, living, { room: "group:none" })).toMatchObject({ status: "not_found" })
    expect(parseProposals([1])).toEqual([1])
    expect(parseProposals('{"op":"add"}')).toBeNull()
    expect(parseProposals("] [")).toBeNull()
    expect(parseProposals('["a"] and ["b"]')).toBeNull()
    expect(parseProposals('"[1]"')).toEqual([1])
    expect(parseProposals(7)).toBeNull()
  })
})

describe("empty quick reflections (#1145)", () => {
  const fill = (count: number) => say(Array.from({ length: count - 4 }, (_, k): ObserveEvent => ({
    type: "message", from: "theo", text: `message ${k}`, at: at(10 + k),
  })))

  it("retries an empty large batch before marking it read, and keeps arrivals out of both attempts", async () => {
    await fill(125)
    const asked: ThinkRequest[] = []
    const think: Think = async (request) => {
      asked.push(request)
      expect((await living.getRoom(ROOM))!.lastReflectedAt).toBeUndefined()
      if (asked.length === 1) {
        await say([{ type: "message", from: "juno", text: "a later message", at: at(200) }])
        return "[]"
      }
      expect(request.prompt).toContain(asked[0].prompt)
      expect(request.prompt).not.toContain("a later message")
      expect(request.prompt).toContain("Return []")
      return JSON.stringify([{ op: "add", about: { person: "theo" }, kind: "preference", text: "no emojis", evidence: ev("o4") }])
    }
    const result = await reflect(friends, living, { depth: "quick", now: T0 }, think)
    expect(result).toMatchObject({ status: "reflected", read: 120, proposed: 1, attempts: 2, applied: { added: 1 }, rejected: [], unreflected: 6 })
    expect(asked).toHaveLength(2)
    expect(await living.getImpressions({ person: "theo" })).toMatchObject([{ text: "no emojis" }])
    const next = await reflect(friends, living, { depth: "quick", now: T0 }, lane([]).think)
    expect(next).toMatchObject({ read: 6, proposed: 0, attempts: 1, unreflected: 0 })
  })

  it.each([[49, 1], [50, 2]])("finishes a genuinely empty %i-observation batch after %i attempts", async (count, attempts) => {
    await fill(count)
    const { think, asked } = lane([])
    expect(await reflect(friends, living, { room: ROOM, now: T0 }, think)).toMatchObject({
      status: "reflected", read: count, proposed: 0, attempts, unreflected: 0, rejected: [],
    })
    expect(asked).toHaveLength(attempts)
    expect(await living.listImpressions()).toEqual([])
    expect(await reflect(friends, living, { room: ROOM, now: T0 }, think)).toMatchObject({ status: "nothing_new" })
    expect(asked).toHaveLength(attempts)
  })

  it.each([null, "not an array", '[{"op":"add"'])("leaves the batch unread when the retry returns %s", async (answer) => {
    await fill(50)
    let attempts = 0
    const result = await reflect(friends, living, { room: ROOM, now: T0 }, async () => ++attempts === 1 ? "[]" : answer)
    expect(result).toMatchObject({ status: "needs_thought", read: 0, attempts: 2, next: expect.stringContaining("proposed nothing for 50 observations") })
    expect((await living.getRoom(ROOM))!.lastReflectedAt).toBeUndefined()
    expect(await living.listImpressions()).toEqual([])
    expect(await reflect(friends, living, { room: ROOM, now: T0, proposals: [] })).toMatchObject({ read: 50, proposed: 0, attempts: 0, unreflected: 0 })
  })

  it("preserves a thrown retry error and leaves every observation unread", async () => {
    await fill(50)
    let attempts = 0
    await expect(reflect(friends, living, { room: ROOM, now: T0 }, async () => {
      if (++attempts === 1) return "[]"
      throw new Error("model unavailable")
    })).rejects.toThrow("model unavailable")
    expect(attempts).toBe(2)
    expect((await living.getRoom(ROOM))!.lastReflectedAt).toBeUndefined()
  })

  it("keeps deep passes and explicit proposals at one decision", async () => {
    await fill(50)
    const { think, asked } = lane([])
    expect(await reflect(friends, living, { depth: "deep", now: T0 }, think)).toMatchObject({ read: 50, proposed: 0, attempts: 1 })
    expect(asked).toHaveLength(1)
    await fill(54)
    const brief = await reflect(friends, living, { room: ROOM, now: T0 })
    expect(brief).toMatchObject({ status: "needs_thought", read: 0, attempts: 0 })
    expect(await reflect(friends, living, { room: ROOM, now: T0, proposals: [] }, think)).toMatchObject({ read: 50, proposed: 0, attempts: 0 })
    expect(asked).toHaveLength(1)
  })

  it("checks the retry's proposals against real evidence", async () => {
    await fill(50)
    let attempts = 0
    const result = await reflect(friends, living, { room: ROOM, now: T0 }, async () => ++attempts === 1 ? "[]" : JSON.stringify([
      { op: "add", about: { person: "theo" }, kind: "preference", text: "invented", evidence: ev("missing") },
    ]))
    expect(result).toMatchObject({ read: 50, proposed: 1, attempts: 2, applied: { added: 0 }, rejected: [{ reason: expect.stringContaining("needs evidence") }] })
    expect(await living.listImpressions()).toEqual([])
  })

  it("counts only its own newly read observations when another pass finishes first", async () => {
    await fill(50)
    let attempts = 0
    const result = await reflect(friends, living, { room: ROOM, now: T0 }, async () => {
      if (++attempts === 1) {
        expect(await reflect(friends, living, { room: ROOM, now: T0 }, lane([]).think)).toMatchObject({ read: 50, unreflected: 0 })
      }
      return "[]"
    })
    expect(result).toMatchObject({ read: 0, proposed: 0, attempts: 2, unreflected: 0 })
  })
})

describe("a room with more new observations than a pass reads", () => {
  const read = (prompt: string) => [...prompt.matchAll(/^(o\d+) /gm)].map((m) => Number(m[1].slice(1)))
  const messages = (count: number, when: (k: number) => number) => Array.from({ length: count }, (_, k): ObserveEvent => ({ type: "message", from: "theo", text: `message ${k}`, at: at(when(k)) }))

  for (const [depth, budget] of [["quick", 120], ["deep", 400]] as const) {
    it(`reads the oldest first on a ${depth} pass, says how many wait, and reads them next time`, async () => {
      // Rooms with nothing new take no share.
      await observe(friends, living, { room: { id: "dm:quiet", kind: "direct" }, events: messages(1, () => 0), now: T0 })
      await reflect(friends, living, { depth, now: T0 }, lane([]).think)
      await say(messages(budget + 30, (k) => 10 + k))
      const { think, asked } = lane([])
      expect(await reflect(friends, living, { depth, now: T0 }, think)).toMatchObject({ status: "reflected", unreflected: 30 })
      expect(await reflect(friends, living, { depth, now: T0 }, think)).toMatchObject({ status: "reflected", unreflected: 0 })
      expect(asked.map(({ prompt }) => read(prompt).length)).toEqual(depth === "quick" ? [budget, budget, 30] : [budget, 30])
      const passes = depth === "quick" ? [asked[0], asked[2]] : asked
      expect(passes.flatMap(({ prompt }) => read(prompt))).toEqual(Array.from({ length: budget + 30 }, (_, k) => 5 + k))
    })
  }

  it("splits the brief between the rooms with something new", async () => {
    await reflect(friends, living, { depth: "quick", now: T0 }, lane([]).think)
    for (const id of ["dm:a", "dm:b"]) await observe(friends, living, { room: { id, kind: "direct" }, events: messages(63, (k) => 10 + k), now: T0 })
    const { think, asked } = lane([])
    expect(await reflect(friends, living, { depth: "quick", now: T0 }, think)).toMatchObject({ unreflected: 6 })
    expect(read(asked[0].prompt)).toHaveLength(120)
  })

  it("never leaves out one said at the same moment as the last one read, or one that arrived out of order", async () => {
    await reflect(friends, living, { room: ROOM, now: T0 }, lane([]).think)
    // o5 to o129: the 118th to 123rd share a moment; o130 arrives last but was said first, so the next pass reads it.
    await say([...messages(125, (k) => (k >= 117 && k < 123 ? 200 : k < 117 ? 20 + k : 201 + k)), ...messages(1, () => 10)])
    const { think, asked } = lane([])
    expect(await reflect(friends, living, { room: ROOM, now: T0 }, think)).toMatchObject({ unreflected: 6 })
    expect(await reflect(friends, living, { room: ROOM, now: T0 }, think)).toMatchObject({ unreflected: 0 })
    expect(read(asked[1].prompt)).toEqual(read(asked[0].prompt))
    expect(read(asked[2].prompt)[0]).toBe(130)
    expect([asked[0], asked[2]].flatMap(({ prompt }) => read(prompt)).sort((a, b) => a - b)).toEqual(Array.from({ length: 126 }, (_, k) => 5 + k))
  })

  it("reads what it is told of late, whoever said it, once", async () => {
    const late = (...events: ObserveEvent[]) => observe(friends, living, { room: { id: ROOM }, events, now: T0 })
    const quick = async () => {
      const { think, asked } = lane([])
      const result = await reflect(friends, living, { room: ROOM, now: T0 }, think)
      return { result, prompt: asked[0]?.prompt ?? "" }
    }
    await say(messages(2, (k) => 30 + 3 * k))
    await quick()
    expect(await late({ type: "message", from: "sam", text: "is the blue one free?", at: at(31) }, { type: "message", from: "agent", text: "it is noted", at: at(32) })).toMatchObject({ unreflected: 2 })
    const { result, prompt } = await quick()
    expect(result).toMatchObject({ status: "reflected", unreflected: 0 })
    expect(prompt).toContain("is the blue one free?")
    expect(prompt).toContain("it is noted")
    expect((await quick()).result).toMatchObject({ status: "nothing_new" })
  })

  it("doesn't count what arrived while the agent thought over its brief as read", async () => {
    await reflect(friends, living, { room: ROOM, now: T0 })
    await say(messages(2, (k) => 30 + k))
    expect(await reflect(friends, living, { room: ROOM, proposals: [], now: T0 })).toMatchObject({ status: "reflected", read: 4, unreflected: 2 })
    // Proposals nobody asked for mark nothing as read.
    expect(await reflect(friends, living, { room: ROOM, proposals: [], now: T0 })).toMatchObject({ read: 0, unreflected: 2 })
    const { think, asked } = lane([])
    await reflect(friends, living, { room: ROOM, now: T0 }, think)
    expect(read(asked[0].prompt)).toEqual([5, 6])
  })

  it("keeps the later mark when two passes overlap", async () => {
    const slow: Think = async () => {
      await say(messages(1, () => 40))
      await reflect(friends, living, { room: ROOM, now: T0 }, lane([]).think)
      return "[]"
    }
    expect(await reflect(friends, living, { room: ROOM, now: T0 }, slow)).toMatchObject({ unreflected: 0 })
    expect((await living.getRoom(ROOM))!.lastReflectedAt).toBe(at(40))
  })

  it("leaves a room forgotten during the pass forgotten", async () => {
    for (const [answer, status] of [["[]", "reflected"], [null, "needs_thought"]] as const) {
      await say(messages(1, () => 50))
      const forgetful: Think = async () => {
        for (const file of readdirSync(join(dir, "_rooms"))) rmSync(join(dir, "_rooms", file))
        return answer
      }
      expect(await reflect(friends, living, { room: ROOM, now: T0 }, forgetful)).toMatchObject({ status, ...(answer ? { unreflected: 0 } : {}) })
      expect(await living.getRoom(ROOM)).toBeNull()
    }
  })
})

describe("follow-ups keep to the limits people set (#1052)", () => {
  const limit = async (about: string, text: string, more: Partial<Parameters<typeof correctImpression>[2]> = {}) => {
    const r = await correctImpression(friends, living, { about: { person: about }, kind: "limit", text, askedBy: "theo", secret: true, now: T0, ...more })
    if (!r.ok || !("after" in r)) throw new Error(JSON.stringify(r))
    return r.after.id
  }
  const followUp = async (text: string) => {
    const made = newImpression({ about: { person: "juno" }, kind: "follow_up", text, basis: "stated", evidence: [], now: T0 })
    await living.updateImpressions({ person: "juno" }, (list) => [...list, made])
    return made.id
  }
  const juno = () => living.getImpressions({ person: "juno" })

  it("puts every limit that holds last in the brief, with who set it and for how long, and leaves out one that ended", async () => {
    friends.records.set("sam", person("sam", "Sam"))
    await limit("sam", "Keep my plans out of what you tell Sam", { from: "2026-12-19", until: "2026-12-30" })
    await limit("sam", "Don't text Sam today", { until: "2026-12-19T00:00:00Z", now: days(-2) })
    await living.updateImpressions({ person: "sam" }, (list) => [...list, newImpression({ about: { person: "sam" }, kind: "limit", text: "No calls", basis: "stated", evidence: [], now: T0 })])
    // Sam said nothing in this room and nobody named them.
    const { think, asked } = lane([])
    await reflect(friends, living, { room: ROOM, now: T0 }, think)
    const [before, limits] = asked[0].prompt.split("# Current limits, which every follow_up keeps to\n")
    expect(before).toContain("# Observations since the last reflection")
    expect(limits).toContain('about person "sam" (Sam): limit, stated, strength 0.90: Keep my plans out of what you tell Sam (set by Theo, whose words these are, holds from 2026-12-19T00:00:00.000Z until 2026-12-31T00:00:00.000Z, secret true')
    expect(limits).toContain("No calls (secret unknown")
    expect(asked[0].prompt).not.toContain("Don't text Sam today")
    expect(asked[0].prompt).toContain('Sam = "sam"')
    expect(asked[0].system).toContain("a promise a limit rules out isn't kept")
  })

  it("closes a follow-up a limit rules out, and tells the next passes not to write it again while the limit holds", async () => {
    const hold = await limit("juno", "Don't tell Juno about the job", { until: "2026-12-30" })
    const ended = await limit("theo", "Quiet please", { until: "2026-12-19T00:00:00Z", now: days(-2) })
    const tell = await followUp("Tell Juno about the job")
    const trait = newImpression({ about: { person: "juno" }, kind: "trait", text: "kind", basis: "stated", evidence: [], now: T0 })
    await living.updateImpressions({ person: "juno" }, (list) => [...list, trait])
    const { think, asked } = lane([
      { op: "rule_out", impression: tell, limit: "i-none" },
      { op: "rule_out", impression: tell, limit: ended },
      { op: "rule_out", impression: tell },
      { op: "rule_out", impression: trait.id, limit: hold },
      { op: "rule_out", limit: hold },
      { op: "rule_out", impression: tell, limit: hold },
      { op: "rule_out", impression: tell, limit: hold },
      { op: "add", about: { person: "juno" }, kind: "follow_up", text: "tell Juno about the job!", evidence: ev("o2") },
      { op: "add", about: { person: "theo" }, kind: "follow_up", text: "Tell Juno about the job", evidence: ev("o1") },
      { op: "add", about: { person: "juno" }, kind: "follow_up", text: "ask how the week went", evidence: ev("o2") },
    ])
    const r = await reflect(friends, living, { now: T0 }, think)
    expect(r).toMatchObject({ applied: { ruledOut: 1, added: 2 } })
    if (r.status !== "reflected") throw new Error(r.status)
    expect(r.rejected.map((x) => x.index)).toEqual([0, 1, 2, 3, 4, 6, 7])
    expect(r.rejected.at(-1)!.reason).toBe("a limit that still holds rules this follow-up out")
    expect((await juno()).find((i) => i.id === tell)).toMatchObject({ ruledOutBy: hold })
    expect(asked[0].prompt).not.toContain("# Follow-ups ruled out")

    // The deep pass keeps it, the next brief lists it by its limit and not as an open one, and keep_up leaves it out.
    await reflect(friends, living, { depth: "deep", now: days(2) }, think)
    expect(asked[1].prompt).toContain(`# Follow-ups ruled out\n- about person "juno" (Juno): Tell Juno about the job (ruled out by ${hold})`)
    expect(asked[1].prompt).not.toContain(tell)
    expect((await keepUp(friends, living, { now: days(2) })).followUps.map((f) => f.id)).not.toContain(tell)

    // Once the limit ends and a month has gone by, a deep pass lets it go.
    await reflect(friends, living, { depth: "deep", now: days(45), proposals: [] })
    expect((await juno()).map((i) => i.id)).not.toContain(tell)
  })

  it("keeps it closed however long the limit holds, in new words too, and through a merge", async () => {
    const hold = await limit("juno", "Don't tell Juno about the job")
    const closed = { ...newImpression({ about: { person: "juno" }, kind: "follow_up", text: "Tell Juno about the job", basis: "inferred", evidence: [], now: T0 }), doneAt: T0.toISOString(), ruledOutBy: hold }
    await living.updateImpressions({ person: "juno" }, (list) => [...list, closed])
    // An inference has faded by day 90, but its limit still holds.
    expect(await limit("juno", "Don't tell Juno about the job till I have", { replaces: hold, now: days(1) })).toBe(hold)
    await reflect(friends, living, { depth: "deep", now: days(90), proposals: [] })
    expect((await juno()).map((i) => i.id)).toContain(closed.id)
    const open = await followUp("ask how the week went")
    const r = await reflect(friends, living, {
      depth: "deep",
      now: T0,
      proposals: [{ op: "merge", impressions: [open, closed.id], text: "Tell Juno about the job" }, { op: "add", about: { person: "juno" }, kind: "follow_up", text: "Tell Juno about the job", evidence: ev("o2") }],
    })
    expect(r).toMatchObject({ applied: { merged: 0, added: 0 }, rejected: [{ index: 0 }, { index: 1 }] })

    // The agent can still save it itself, as a new one that is open.
    const saved = await correctImpression(friends, living, { about: { person: "juno" }, kind: "follow_up", text: "Tell Juno about the job", now: T0 })
    expect(saved).toMatchObject({ status: "added" })
  })

  it("lets the agent close one itself, naming the limit, and only a limit that holds", async () => {
    const hold = await limit("juno", "Don't tell Juno about the job")
    const tell = await followUp("Tell Juno about the job")
    const close = (limitId?: string) => observe(friends, living, { room: { id: ROOM }, events: [{ type: "ruled_out", from: "agent", impressionId: tell, limitId, at: at(9) }], now: T0 })
    expect(await close()).toMatchObject({ status: "invalid", message: expect.stringContaining("limitId") })
    expect(await observe(friends, living, { room: { id: ROOM }, events: [{ type: "ruled_out", from: "agent", limitId: hold }] })).toMatchObject({ status: "invalid" })
    expect(await close("i-none")).toMatchObject({ closedFollowUps: [] })
    expect(await close(hold)).toMatchObject({ closedFollowUps: [tell] })
    expect((await juno()).find((i) => i.id === tell)).toMatchObject({ ruledOutBy: hold, doneAt: at(9) })
    const { think, asked } = lane([])
    await reflect(friends, living, { room: ROOM, now: T0 }, think)
    expect(asked[0].prompt).toContain(`you closed ${tell}, ruled out by ${hold}`)
  })

  it("keeps evidence references for a shared limit without repeating its quote", async () => {
    await reflect(friends, living, {
      room: ROOM, now: T0, proposals: [
        { op: "add", about: { person: "theo" }, kind: "limit", text: "no emojis please", evidence: ev("o4") },
      ],
    })
    const [limit] = await living.getImpressions({ person: "theo" })
    const followUps = ["Ask about the audition", "Share the date"].map((text) =>
      newImpression({ about: { person: "theo" }, kind: "follow_up", text, basis: "stated", evidence: [], now: T0 }),
    )
    await living.updateImpressions({ person: "theo" }, (list) => [...list, ...followUps])

    const result = await keepUp(friends, living, { now: T0 })
    expect(result.followUps.map((item) => item.limitIds)).toEqual([[limit.id], [limit.id]])
    expect(result.limits).toHaveLength(1)
    expect(result.limits[0].why).toEqual([{ room: ROOM, observationId: "o4", at: at(3) }])
    expect(result.text.split("no emojis please")).toHaveLength(2)
  })

  it("keep_up shows the limits beside an older follow-up, and says which are a secret", async () => {
    friends.records.set("sam", person("sam", "Sam Reed"))
    friends.records.set("blank", person("blank", ""))
    const old = await followUp("Tell Juno about the job, and ask Sam along")
    const plain = newImpression({ about: { person: "theo" }, kind: "follow_up", text: "ask how the audition went", basis: "stated", evidence: [], now: T0 })
    const group = newImpression({ about: { room: ROOM }, kind: "follow_up", text: "share the news", basis: "stated", evidence: [], now: T0 })
    const elsewhere = newImpression({ about: { room: "group:gone" }, kind: "follow_up", text: "say hello", basis: "stated", evidence: [], now: T0 })
    await living.updateImpressions({ person: "theo" }, () => [plain])
    const quiet = newImpression({ about: { room: ROOM }, kind: "limit", text: "No links in here", basis: "stated", evidence: [], now: T0, extra: { secret: false } })
    await living.updateImpressions({ room: ROOM }, () => [group, quiet])
    await living.updateImpressions({ room: "group:gone" }, () => [elsewhere])
    const secret = await limit("juno", "Don't tell Juno about the job", { now: days(1) })
    const manners = await limit("sam", "Don't text Sam", { secret: false, now: days(1) })
    await say([{ type: "message", from: "theo", to: ["juno"], text: "hey", at: at(20) }])

    // Pat is linked to the group but has said nothing there, and set a limit about themselves.
    friends.records.set("pat", { ...person("pat", "Pat"), externalIds: [{ provider: "imessage-handle", externalId: ROOM, linkedAt: T0.toISOString() }] })
    const own = await limit("pat", "Don't call me before noon", { askedBy: "pat", secret: undefined, now: days(1) })
    friends.records.set("nameless", { ...person("nameless", ""), name: undefined as unknown as string })

    const r = await keepUp(friends, living, { now: days(1) })
    const limits = (id: string) => r.followUps.find((f) => f.id === id)!.limitIds.sort()
    expect(limits(old)).toEqual([secret, manners].sort())
    expect(limits(plain.id)).toEqual([])
    expect(limits(group.id)).toEqual([secret, quiet.id, own].sort())
    expect(limits(elsewhere.id)).toEqual([])
    expect(r.limits.map((l) => l.id).sort()).toEqual([secret, manners, quiet.id, own].sort())
    expect(r.limits.find((l) => l.id === secret)).toMatchObject({ about: { person: "juno" }, secret: true })
    expect(r.limits.find((l) => l.id === manners)).toMatchObject({ about: { person: "sam" }, secret: false })
    expect(r.limits.find((l) => l.id === quiet.id)).toMatchObject({ about: { room: ROOM }, secret: false })
    expect(r.limits.find((l) => l.id === own)).toMatchObject({ about: { person: "pat" }, saidBy: "pat" })
    expect(JSON.stringify(r).split("Don't tell Juno about the job")).toHaveLength(2)
    expect(r.text).toContain(`Never let Juno know it, or that there is one. (limitId ${secret})`)
    expect(r.text.split("\n").find((l) => l.includes("audition went"))).not.toContain("ruled_out")

    // Nobody Juno asks learns of it: her own view has neither the limit nor what it closed.
    await observe(friends, living, { room: { id: ROOM }, events: [{ type: "ruled_out", from: "agent", impressionId: old, limitId: secret }], now: days(1) })
    const hers = await askImpressions(friends, living, { about: { person: "juno" }, askedBy: "juno", now: days(1) })
    expect(JSON.stringify(hers)).not.toContain("job")

    // A store that can't list people still shows the limits about the person.
    const alone: FriendStore = { get: (id) => friends.get(id), put: async () => {}, delete: async () => {}, findByExternalId: async () => null }
    const next = await followUp("Tell Juno the date")
    expect((await keepUp(alone, living, { now: days(1) })).followUps.find((f) => f.id === next)!.limitIds).toEqual([secret])
  })
})

describe("a follow-up that was overtaken (#1065)", () => {
  const open = async () => (await keepUp(friends, living, { now: T0 })).followUps.map((f) => f.text)
  const followUp = async (text: string, observationId = "o1") => {
    await reflect(friends, living, { room: ROOM, now: T0, proposals: [{ op: "add", about: { person: "theo" }, kind: "follow_up", text, evidence: ev(observationId) }] })
    return (await living.getImpressions({ person: "theo" })).find((item) => item.text === text)!
  }
  const tell = (...events: ObserveEvent[]) => observe(friends, living, { room: { id: ROOM }, events, now: T0 })
  const closed = async (id: string) => (await living.getImpressions({ person: "theo" })).find((item) => item.id === id)!

  it("is closed by a quick pass, not as done, with the message that settled it, whoever sent it", async () => {
    const audition = await followUp("Ask how the audition went")
    const emojis = await followUp("Ask whether emojis are still out", "o4")
    expect(audition.basis).toBe("inferred")
    await tell({ type: "message", from: "juno", text: "the play is cancelled, no auditions", at: at(9) })
    const { think, asked } = lane([{ op: "end", impressions: [audition.id], evidence: ev("o5") }])
    expect(await reflect(friends, living, { room: ROOM, now: T0 }, think)).toMatchObject({ applied: { ended: 1 }, rejected: [] })
    expect(asked[0].system).toContain("end also closes a current follow_up that was overtaken")
    expect(await closed(audition.id)).toMatchObject({ doneAt: T0.toISOString(), overtakenBy: "o5", evidence: [{ observationId: "o1" }, { observationId: "o5", quote: "the play is cancelled, no auditions" }] })
    expect(await open()).toEqual([emojis.text])
    // Once closed it stays as it is, and nothing said before it began can settle one.
    const again = [{ op: "end", impressions: [audition.id], evidence: ev("o4") }, { op: "end", impressions: [emojis.id], evidence: ev("o1") }]
    expect(await reflect(friends, living, { room: ROOM, now: T0, proposals: again })).toMatchObject({ applied: { ended: 0 }, rejected: [{ reason: `${audition.id} is not one of the ids in the brief` }, { reason: `${emojis.id} came up again after those words, or they say nothing, so they can't settle it` }] })
    expect(await reflect(friends, living, { depth: "deep", now: T0, proposals: [] })).toMatchObject({ letGo: 0 })
    expect(await reflect(friends, living, { depth: "deep", now: days(31), proposals: [] })).toMatchObject({ letGo: 1 })
    expect(await open()).toEqual([emojis.text])
  })

  it("is shown to a quick pass where only someone else spoke, with the last words it came from", async () => {
    const audition = await followUp("Ask how the audition went")
    await reflect(friends, living, { room: ROOM, now: T0 }, lane([]).think)
    await tell({ type: "message", from: "juno", text: "the play is cancelled, no auditions", at: at(9) })
    const { think, asked } = lane([{ op: "end", impressions: [audition.id], evidence: ev("o5") }])
    expect(await reflect(friends, living, { room: ROOM, now: T0 }, think)).toMatchObject({ applied: { ended: 1 } })
    const line = asked[0].prompt.split("\n").find((l) => l.startsWith(`- ${audition.id} `))
    expect(line).toContain('(from "')
    expect(line).toContain(audition.evidence[0].at.slice(0, 16))
    expect(asked[0].prompt).toContain("# Follow-ups before you answer")
  })

  it("revisits already reflected messages in a deep pass to settle an open follow-up", async () => {
    const audition = await followUp("Ask how the audition went")
    await reflect(friends, living, { room: ROOM, now: T0 }, lane([]).think)
    await tell({ type: "message", from: "juno", text: "the play is cancelled, no auditions", at: at(9) })
    await reflect(friends, living, { room: ROOM, now: T0 }, lane([]).think)
    const before = await living.getRoom(ROOM)
    const { think, asked } = lane([{ op: "end", impressions: [audition.id], evidence: ev("o5") }])
    expect(await reflect(friends, living, { depth: "deep", now: T0 }, think)).toMatchObject({ applied: { ended: 1 }, rejected: [], unreflected: 0 })
    expect(asked[0].prompt).toContain("# Previously reflected observations for checking open follow-ups and limits only")
    expect(asked[0].prompt).toContain("the play is cancelled, no auditions")
    expect((await living.getRoom(ROOM))?.lastReflectedAt).toBe(before?.lastReflectedAt)
    expect((await closed(audition.id)).overtakenBy).toBe("o5")
  })

  it("is still settled from old words after someone who set a limit has written a lot elsewhere", async () => {
    await followUp("Ask how the audition went")
    await correctImpression(friends, living, { about: { person: "juno" }, kind: "limit", text: "No visits until the hold is lifted", askedBy: "theo", now: T0 })
    await tell({ type: "message", from: "juno", text: "the play is cancelled", at: at(9) })
    const other = "group:imessage;+;chat9"
    await observe(friends, living, { room: { id: other }, now: days(1), events: Array.from({ length: 105 }, (_, i) => ({ type: "message" as const, from: "theo", text: `chatter ${i}.`, at: at(20 + i) })) })
    for (const room of [ROOM, other]) await reflect(friends, living, { room, now: days(1) }, lane([]).think)
    const { think, asked } = lane([])
    await reflect(friends, living, { depth: "deep", now: days(1) }, think)
    const [, history] = asked[0].prompt.split("# Previously reflected observations")
    expect(history).toContain("the play is cancelled")
    expect(history).toContain("chatter 104.")
    expect(history).not.toContain("chatter 0.")
  })

  it("stays open when it came up again since, or what is cited says nothing", async () => {
    const audition = await followUp("Ask how the audition went")
    await tell({ type: "message", from: "juno", text: "cancelled", at: at(9) }, { type: "message", from: "theo", text: "it's back on", at: at(10) }, { type: "rest", from: "agent", at: at(11) })
    const proposals = [{ op: "confirm", impression: audition.id, evidence: ev("o6") }, { op: "end", impressions: [audition.id], evidence: ev("o5") }, { op: "end", impressions: [audition.id], evidence: ev("o7") }]
    expect(await reflect(friends, living, { room: ROOM, now: T0, proposals })).toMatchObject({ applied: { confirmed: 1, ended: 0 }, rejected: [{ index: 1 }, { index: 2 }] })
    expect(await open()).toEqual([audition.text])
  })

  it("is the only kind with its own way to close that end takes: where someone is stays", async () => {
    const away = newImpression({ about: { person: "theo" }, kind: "whereabouts", text: "in Leeds", basis: "stated", evidence: [], now: T0 })
    await living.updateImpressions({ person: "theo" }, () => [away])
    const proposals = [{ op: "end", impressions: [away.id], evidence: ev("o1") }]
    expect(await reflect(friends, living, { room: ROOM, now: T0, proposals })).toMatchObject({ applied: { ended: 0 }, rejected: [{ reason: `end is not for a whereabouts: ${away.id}` }] })
  })

  it("stays open when the agent names no message that settled it", async () => {
    const audition = await followUp("Ask how the audition went")
    const close = (replyTo: string) => tell({ type: "overtaken", from: "agent", impressionId: audition.id, replyTo, at: at(10) })
    expect(await close("nowhere")).toMatchObject({ closedFollowUps: [] })
    expect(await close("o1")).toMatchObject({ closedFollowUps: [] })
    expect(await open()).toEqual([audition.text])
    const { think, asked } = lane([])
    await reflect(friends, living, { room: ROOM, now: T0 }, think)
    expect(asked[0].prompt).toContain(`you tried to close, though it is still open, ${audition.id}`)
  })

  it("is closed by the agent's own words about a photo, or by a message that already cast doubt on it", async () => {
    const [audition, emojis] = [await followUp("Ask how the audition went"), await followUp("Ask whether emojis are still out", "o4")]
    await tell({ type: "message", from: "juno", at: at(8) }, { type: "message", from: "juno", text: "emojis are back, Theo says", at: at(9) })
    await reflect(friends, living, { room: ROOM, now: T0, proposals: [{ op: "contradict", impression: emojis.id, evidence: ev("o6") }] })
    const told = await tell(
      { type: "overtaken", from: "agent", impressionId: audition.id, replyTo: "o5", text: "her photo shows it is cancelled", at: at(10) },
      { type: "overtaken", from: "agent", impressionId: emojis.id, replyTo: "o6", at: at(11) },
    )
    expect(told).toMatchObject({ closedFollowUps: [audition.id, emojis.id] })
    expect(await closed(audition.id)).toMatchObject({ overtakenBy: "o7" })
    expect(await closed(emojis.id)).toMatchObject({ overtakenBy: "o6" })
  })

  it("takes only the message that settled it as its evidence, so the others stay when it is forgotten", async () => {
    const audition = await followUp("Ask how the audition went")
    await tell({ type: "message", from: "juno", text: "my play is cancelled", at: at(9) }, { type: "message", from: "juno", text: "so no auditions for anyone", at: at(10) })
    await reflect(friends, living, { room: ROOM, now: T0, proposals: [{ op: "end", impressions: [audition.id], evidence: [...ev("o5"), ...ev("o6")] }] })
    expect((await closed(audition.id)).evidence.map((e) => e.observationId)).toEqual(["o1", "o6"])
    await forget(friends, living, { about: { person: "theo" }, now: T0 })
    const left = (await living.getRoom(ROOM))!.observations.map((o) => o.text)
    expect(left).toEqual(expect.arrayContaining(["my play is cancelled", "so no auditions for anyone"]))
  })

  it("keeps someone else's message that settled it when the one it is about is forgotten, but not the agent's note", async () => {
    const [audition, emojis] = [await followUp("Ask how the audition went"), await followUp("Ask whether emojis are still out", "o4")]
    await tell({ type: "message", from: "juno", text: "my play is cancelled", at: at(9) }, { type: "overtaken", from: "agent", impressionId: audition.id, replyTo: "o5", at: at(10) }, { type: "overtaken", from: "agent", impressionId: emojis.id, text: "he sent three himself", at: at(11) })
    expect(await forget(friends, living, { about: { person: "theo" }, now: T0 })).toMatchObject({ status: "forgotten" })
    const left = (await living.getRoom(ROOM))!.observations.map((o) => o.text)
    expect(left).toContain("my play is cancelled")
    expect(left).not.toContain("he sent three himself")
  })

  it("is closed by the agent, naming the message that settled it or saying why", async () => {
    const [audition, emojis] = [await followUp("Ask how the audition went"), await followUp("Ask whether emojis are still out", "o4")]
    await tell({ type: "message", from: "theo", messageId: "m9", text: "no auditions after all", at: at(9) })
    expect((await keepUp(friends, living, { now: T0 })).text).toContain("or overtaken with it")
    const told = await tell({ type: "overtaken", from: "agent", impressionId: audition.id, replyTo: "m9", at: at(10) }, { type: "overtaken", from: "agent", impressionId: emojis.id, text: "he sent three himself", at: at(11) })
    expect(told).toMatchObject({ closedFollowUps: [audition.id, emojis.id] })
    expect(await closed(audition.id)).toMatchObject({ overtakenBy: "o5", evidence: [{ observationId: "o1" }, { observationId: "o5", quote: "no auditions after all" }] })
    expect(await closed(emojis.id)).toMatchObject({ overtakenBy: "o7", evidence: [{ observationId: "o4" }, { observationId: "o7", quote: "he sent three himself" }] })
    expect(await open()).toEqual([])
    const { think, asked } = lane([])
    await reflect(friends, living, { room: ROOM, now: T0 }, think)
    expect(asked[0].prompt).toContain(`you closed ${emojis.id}, settled some other way: "he sent three himself"`)
    for (const event of [{ replyTo: "m9" }, { impressionId: emojis.id }, { impressionId: emojis.id, text: " " }]) expect(await tell({ type: "overtaken", from: "agent", ...event })).toMatchObject({ status: "invalid" })
  })
})

describe("dreaming", () => {
  it("consolidates with the strong lane, lets faded impressions go, and keeps its own rhythm", async () => {
    // The one with the first id is kept, as on every copy of the agent.
    const a = { ...newImpression({ about: { person: "theo" }, kind: "trait", text: "careful", basis: "inferred", evidence: [], now: T0 }), id: "i-0" }
    const b = { ...newImpression({ about: { person: "theo" }, kind: "trait", text: "thorough", basis: "stated", evidence: [], now: T0 }), confirmations: 2 }
    const guess = newImpression({ about: { person: "theo" }, kind: "trait", text: "anxious", basis: "inferred", evidence: [], now: T0 })
    const faded = { ...newImpression({ about: { person: "juno" }, kind: "trait", text: "old news", basis: "inferred", evidence: [], now: T0 }), strength: 0.01 }
    const done = { ...newImpression({ about: { person: "juno" }, kind: "follow_up", text: "ask about the move", basis: "inferred", evidence: [], now: T0 }), doneAt: T0.toISOString() }
    const roomNote = newImpression({ about: { room: ROOM }, kind: "norm", text: "teasing", basis: "inferred", evidence: [], now: T0 })
    await living.updateImpressions({ person: "theo" }, () => [a, b, guess])
    await living.updateImpressions({ person: "juno" }, () => [faded, done])
    await living.updateImpressions({ room: ROOM }, () => [roomNote])
    const { think, asked } = lane([
      { op: "merge", impressions: [a.id, b.id], text: "careful and thorough" },
      { op: "merge", impressions: [guess.id, roomNote.id] },
      { op: "merge", impressions: [guess.id, "i-none"] },
      { op: "drop", impression: guess.id },
    ])
    const r = await reflect(friends, living, { now: T0 }, think)
    expect(r).toMatchObject({ status: "reflected", depth: "deep", applied: { merged: 1, dropped: 1 }, letGo: 1, nextDreamAt: days(1).toISOString() })
    if (r.status !== "reflected") throw new Error(r.status)
    expect(r.rejected.map((x) => x.reason)).toEqual(["merge only impressions about the same person or room", "merge needs two or more impression ids from the brief"])
    expect(asked[0]).toMatchObject({ depth: "deep", maxTokens: 32_000 })
    expect(asked[0].system).toContain("deep pass")
    expect(await living.getImpressions({ person: "theo" })).toEqual([
      expect.objectContaining({ id: a.id, text: "careful and thorough", basis: "stated", confirmations: 3 }),
    ])
    // What was done stays a month, to look up.
    expect(await living.getImpressions({ person: "juno" })).toEqual([done])
    expect(await living.getState()).toEqual({ dreamEveryHours: 24, lastDreamAt: T0.toISOString() })
    // A merge without new text keeps the first one's.
    const c = newImpression({ about: { room: ROOM }, kind: "norm", text: "banter", basis: "inferred", evidence: [], now: T0 })
    await living.updateImpressions({ room: ROOM }, (list) => [...list, c])
    await reflect(friends, living, { depth: "deep", now: T0, proposals: [{ op: "merge", impressions: [roomNote.id, c.id], text: " " }] })
    expect((await living.getImpressions({ room: ROOM })).map((i) => i.text)).toEqual(["teasing"])
  })

  it("lets the agent speed it up, slow it down, turn it off, or dream now", async () => {
    expect(await reflect(friends, living, { every: "6h" })).toEqual({ ok: true, status: "rhythm", every: "6h", nextDreamAt: new Date(0).toISOString() })
    expect(await reflect(friends, living, { every: "off" })).toEqual({ ok: true, status: "rhythm", every: "off" })
    expect(await reflect(friends, living, { every: "sometimes" })).toMatchObject({ status: "invalid" })
    expect(await reflect(friends, living, { every: 6 as unknown as string })).toMatchObject({ status: "invalid" })
    const r = await reflect(friends, living, { every: "2d", depth: "deep", proposals: [], now: T0 })
    expect(r).toMatchObject({ status: "reflected", nextDreamAt: days(2).toISOString() })
    const observed = await observe(friends, living, { room: { id: ROOM }, events: [{ type: "rest", from: "agent" }], now: days(1) })
    expect(observed.ok && observed.dreamDue).toBe(false)
  })

  it("sees nothing new in an empty world but still dreams", async () => {
    const empty = new FileLivingStore(join(dir, "empty"))
    const { think, asked } = lane([])
    expect(await reflect(friends, empty, { now: T0 }, think)).toMatchObject({ status: "reflected", letGo: 0 })
    expect(asked[0].prompt).toContain("# Current impressions\n(none)")
    expect(asked[0].prompt).toContain("(none)")
  })
})

describe("the server borrows the client's model through MCP sampling", () => {
  function connect(options: { sampling: boolean; think?: Think; timeoutMs?: number }) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const server = createFriendsMcpServer({
      store: friends,
      living: { store: living, ...(options.think ? { think: options.think } : {}) },
      stdin,
      stdout,
      ...(options.timeoutMs ? { samplingTimeoutMs: { quick: options.timeoutMs, deep: options.timeoutMs } } : {}),
    })
    server.start()
    const inbox: Array<Record<string, unknown>> = []
    let waiters: Array<() => void> = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) inbox.push(JSON.parse(line))
      waiters.forEach((w) => w())
      waiters = []
    })
    const next = async (match: (m: Record<string, unknown>) => boolean) => {
      for (;;) {
        const index = inbox.findIndex(match)
        if (index >= 0) return inbox.splice(index, 1)[0]
        await new Promise<void>((resolve) => waiters.push(resolve))
      }
    }
    const send = (message: unknown) => stdin.write(JSON.stringify(message) + "\n")
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: options.sampling ? { sampling: {} } : {} } })
    return { send, next, stop: () => server.stop() }
  }
  const toolResult = (m: Record<string, unknown>) => JSON.parse((m.result as { content: Array<{ text: string }> }).content[0].text)

  it("asks the client for a cheap model on a quick pass and applies its answer", async () => {
    const c = connect({ sampling: true })
    await c.next((m) => m.id === 1)
    c.send({ jsonrpc: "2.0", method: "notifications/initialized" })
    c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reflect", arguments: { room: ROOM } } })
    const ask = await c.next((m) => m.method === "sampling/createMessage")
    expect(ask.params).toMatchObject({ includeContext: "none", maxTokens: 32_000, modelPreferences: { costPriority: 0.9, intelligencePriority: 0.2 } })
    c.send({ jsonrpc: "2.0", id: "someone-else", result: {} })
    c.send({
      jsonrpc: "2.0",
      id: ask.id,
      result: { role: "assistant", content: { type: "text", text: JSON.stringify([{ op: "add", about: { person: "theo" }, kind: "matters", text: "his audition", evidence: ev("o1") }]) } },
    })
    expect(toolResult(await c.next((m) => m.id === 2))).toMatchObject({ status: "reflected", applied: { added: 1 } })
    c.stop()
  })

  it("gives up on a quick pass the client never answers", async () => {
    const c = connect({ sampling: true, timeoutMs: 30 })
    await c.next((m) => m.id === 1)
    c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reflect", arguments: { room: ROOM } } })
    expect(toolResult(await c.next((m) => m.id === 2)).message).toBe("the client did not answer the quick reflection within 30ms")
    c.stop()
  })

  it("asks for a strong model when dreaming, and reports a refusal or silence as a failure", async () => {
    const c = connect({ sampling: true, timeoutMs: 50 })
    await c.next((m) => m.id === 1)
    c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reflect", arguments: { depth: "deep" } } })
    const ask = await c.next((m) => m.method === "sampling/createMessage")
    expect(ask.params).toMatchObject({ maxTokens: 32_000, modelPreferences: { intelligencePriority: 0.9 } })
    c.send({ jsonrpc: "2.0", id: ask.id, error: { code: -1, message: "user declined" } })
    expect(toolResult(await c.next((m) => m.id === 2))).toMatchObject({ status: "tool_failed", message: "the client refused sampling: user declined" })
    c.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "reflect", arguments: { depth: "deep" } } })
    const ignored = await c.next((m) => m.method === "sampling/createMessage")
    c.send({ jsonrpc: "2.0", id: ignored.id, error: {} })
    expect(toolResult(await c.next((m) => m.id === 3)).message).toBe("the client refused sampling: no reason given")
    c.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "reflect", arguments: { depth: "deep" } } })
    await c.next((m) => m.method === "sampling/createMessage")
    expect(toolResult(await c.next((m) => m.id === 4)).message).toBe("the client did not answer the deep reflection within 50ms")
    c.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "reflect", arguments: { room: ROOM } } })
    const empty = await c.next((m) => m.method === "sampling/createMessage")
    c.send({ jsonrpc: "2.0", id: empty.id, result: {} })
    expect(toolResult(await c.next((m) => m.id === 5))).toMatchObject({ status: "needs_thought" })
    // Cut off, though what arrived happens to parse: it isn't the whole answer.
    c.send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "reflect", arguments: { room: ROOM } } })
    const cut = await c.next((m) => m.method === "sampling/createMessage")
    c.send({ jsonrpc: "2.0", id: cut.id, result: { content: { type: "text", text: "[]" }, stopReason: "maxTokens" } })
    expect(toolResult(await c.next((m) => m.id === 6))).toMatchObject({ status: "needs_thought" })
    expect((await living.getRoom(ROOM))!.lastReflectedAt).toBeUndefined()
    c.stop()
  })

  it("hands back the brief to a client without sampling, and prefers the harness's own lane", async () => {
    const plain = connect({ sampling: false })
    await plain.next((m) => m.id === 1)
    plain.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reflect", arguments: { room: ROOM } } })
    expect(toolResult(await plain.next((m) => m.id === 2))).toMatchObject({ status: "needs_thought" })
    plain.stop()

    const { think, asked } = lane([])
    const own = connect({ sampling: true, think })
    await own.next((m) => m.id === 1)
    own.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reflect", arguments: { room: ROOM } } })
    expect(toolResult(await own.next((m) => m.id === 2))).toMatchObject({ status: "reflected" })
    expect(asked).toHaveLength(1)
    own.stop()
  })

  it("is reachable through dispatch for in-process harnesses", async () => {
    const { think } = lane([])
    const r = await dispatchTool(friends, "reflect", { room: ROOM, depth: "quick" }, undefined, undefined, undefined, undefined, { store: living, think })
    expect(r).toMatchObject({ isError: false, result: { status: "reflected" } })
    const strong = (await correctImpression(friends, living, { about: { person: "theo" }, text: "kind", now: T0 })) as { after: Impression }
    expect(strong.after.basis).toBe("stated")
  })
})

describe("what rested on something temporary ends with it (#1059)", () => {
  const norm = async (about: { person: string } | { room: string }, text: string, observationId: string) => {
    const r = await reflect(friends, living, { room: ROOM, now: T0, proposals: [{ op: "add", about, kind: "norm", text, evidence: ev(observationId) }] })
    expect(r).toMatchObject({ applied: { added: 1 }, rejected: [] })
    return (await living.getImpressions(about)).find((i) => i.text === text && !i.validUntil)!.id
  }
  const later = days(1.5)
  const over = async () => {
    await say([
      { type: "message", from: "theo", text: "The stage is mended, so we're back to normal", at: days(1).toISOString() },
      { type: "message", from: "juno", text: "Yay, all over", at: days(1.1).toISOString() },
    ], later)
  }
  const shown = async () => {
    const r = await perceive(friends, living, { room: ROOM, now: later })
    if (!r.ok) throw new Error(r.message)
    return [r.text, ...r.norms.map((item) => item.text)].join("\n")
  }

  it("ends everything that rested on it at once, keeps the rest, and shows only what still holds", async () => {
    const a = await norm({ room: ROOM }, "No rehearsals", "o1")
    const b = await norm({ room: ROOM }, "The lights stay off", "o3")
    await norm({ room: ROOM }, "No emojis here", "o4")
    const c = await norm({ person: "theo" }, "Takes no visitors", "o4")
    await over()
    expect(await shown()).toContain("The lights stay off")
    const { think, asked } = lane([{ op: "end", impressions: [a, b, c, a], evidence: ev("o5") }])
    const r = await reflect(friends, living, { room: ROOM, now: later }, think)
    expect(r).toMatchObject({ applied: { ended: 3 }, rejected: [] })
    expect(asked[0].prompt).toContain(`No rehearsals (from "I'm auditioning for a play on Friday", said 2026-12-20T16:00Z)`)
    expect(asked[0].prompt.indexOf("No rehearsals")).toBeLessThan(asked[0].prompt.indexOf("The lights stay off"))
    expect(asked[0].prompt).toContain("# Before you answer")
    const text = await shown()
    expect(text).toContain("No emojis here")
    for (const gone of ["No rehearsals", "The lights stay off", "Takes no visitors"]) expect(text).not.toContain(gone)
  })

  it("ends something said outright only on the word of whoever said it, and never a limit, a follow-up or a relation", async () => {
    const theirs = await norm({ person: "theo" }, "Takes no visitors", "o4")
    const guess = await norm({ person: "juno" }, "Leaves early", "o1")
    const told = await correctImpression(friends, living, { about: { person: "juno" }, kind: "norm", text: "Rings first", askedBy: "theo", now: T0 })
    const mine = await correctImpression(friends, living, { about: { room: ROOM }, kind: "norm", text: "I keep the minutes", now: T0 })
    const limit = await correctImpression(friends, living, { about: { person: "juno" }, kind: "limit", text: "Don't tell Juno", askedBy: "theo", now: T0 })
    const id = (r: typeof told) => (r.ok && "after" in r ? r.after.id : "")
    await reflect(friends, living, { room: ROOM, now: T0, proposals: [{ op: "add", about: { person: "juno" }, kind: "follow_up", text: "Ask about the stage", evidence: ev("o2") }] })
    const followUp = (await living.getImpressions({ person: "juno" })).find((i) => i.kind === "follow_up")!.id
    await over()
    const r = await reflect(friends, living, {
      room: ROOM,
      now: later,
      proposals: [
        { op: "end", impressions: [theirs, id(told), id(mine), guess, id(limit), followUp, "i-none", 7], evidence: ev("o6") },
        { op: "end", impressions: [theirs], evidence: [...ev("o5"), ...ev("o6")] },
        { op: "end", impressions: [id(told)], evidence: ev("o5") },
        { op: "end", impressions: [], evidence: ev("o5") },
        { op: "end", evidence: ev("o5") },
        { op: "end", impressions: [id(mine)] },
      ],
    })
    if (!r.ok || r.status !== "reflected") throw new Error(JSON.stringify(r))
    // Juno's word ends the guess about Juno, and a follow-up is the agent's own to close; Theo's ends what Theo said, about
    // himself and about Juno.
    expect(r.applied.ended).toBe(4)
    const outright = "was said outright, so it stays until whoever said it says it is over"
    expect(r.rejected).toEqual([
      { index: 0, reason: `${theirs} ${outright}` },
      { index: 0, reason: `${id(told)} ${outright}` },
      { index: 0, reason: `${id(mine)} ${outright}` },
      { index: 0, reason: "a limit stays in the words it was set in until whoever set it lifts it" },
      { index: 0, reason: "i-none is not one of the ids in the brief" },
      { index: 0, reason: "7 is not one of the ids in the brief" },
      ...[3, 4, 5].map((index) => ({ index, reason: "end needs impression ids from the brief, and evidence: where someone said it is over" })),
    ])
  })

  it("ends a limit that says until something happens on a later word from whoever set it, and no other (#1103)", async () => {
    const limitOn = async (text: string) => {
      const r = await correctImpression(friends, living, { about: { person: "juno" }, kind: "limit", text, askedBy: "theo", now: T0 })
      return r.ok && "after" in r ? r.after.id : ""
    }
    const until = await limitOn("Don't tidy the shed until the hold is lifted")
    const always = await limitOn("No calls after six")
    // Whose word this was isn't known, and it may be a secret from Juno, so nobody's word ends it.
    const unsaid = await correctImpression(friends, living, { about: { person: "juno" }, kind: "limit", text: "Not a word till Friday's news", now: T0 })
    const nobodys = unsaid.ok && "after" in unsaid ? unsaid.after.id : ""
    await say([
      { type: "message", from: "juno", text: "I think the hold is lifted", at: at(20) },
      { type: "message", from: "theo", text: "The hold is lifted!", at: at(21) },
    ])
    const [guess, word] = (await living.getRoom(ROOM))!.observations.slice(-2).map((o) => o.id)
    const stays = "a limit stays in the words it was set in until whoever set it lifts it"
    const pass = (impressions: string[], ...ids: string[]) => reflect(friends, living, { room: ROOM, now: later, proposals: [{ op: "end", impressions, evidence: ids.flatMap((o) => ev(o)) }] })
    expect(await pass([until], guess)).toMatchObject({ applied: { ended: 0 }, rejected: [{ reason: stays }] })
    // Read by a quick pass that missed it, it is there for the deep one.
    await reflect(friends, living, { room: ROOM, now: later }, lane([]).think)
    const { think, asked } = lane([{ op: "end", impressions: [until, always, nobodys], evidence: [...ev(guess), ...ev(word)] }])
    expect(await reflect(friends, living, { depth: "deep", now: later }, think)).toMatchObject({ applied: { ended: 1 }, rejected: [{ reason: stays }, { reason: stays }] })
    const [, history] = asked[0].prompt.split("# Previously reflected observations")
    expect(history).toContain("The hold is lifted!")
    expect(history).not.toContain("I think the hold is lifted")
    const r = await keepUp(friends, living, { now: later, closed: true })
    expect(r.closed).toEqual([{ id: until, name: "Juno", text: "Don't tidy the shed until the hold is lifted", closedAt: at(21), how: "ended", saidBy: "theo", secret: true }])
    expect(r.text).toContain(`limit over: Don't tidy the shed until the hold is lifted, set by Theo. It no longer holds, but never let Juno know there was one (limitId ${until})`)
    expect((await living.getImpressions({ person: "juno" })).find((i) => i.id === always)).not.toHaveProperty("over")
  })

  it("ends one with no name on it on the word of whoever it is about, even before it starts, and lets them set it again (#1103)", async () => {
    const text = "Don't message me until the exam is over"
    await say([{ type: "message", from: "juno", text, at: at(15) }])
    const [first] = (await living.getRoom(ROOM))!.observations.slice(-1).map((o) => o.id)
    const own = await correctImpression(friends, living, { about: { person: "juno" }, kind: "limit", text, from: days(5).toISOString(), secret: false, now: T0 })
    const id = own.ok && "after" in own ? own.after.id : ""
    await say([{ type: "message", from: "juno", text: "The exam is over", at: at(20) }, { type: "message", from: "juno", text, at: at(30) }])
    const [over, again] = (await living.getRoom(ROOM))!.observations.slice(-2).map((o) => o.id)
    await reflect(friends, living, { room: ROOM, now: later, proposals: [{ op: "end", impressions: [id], evidence: ev(over) }] })
    expect((await keepUp(friends, living, { now: later, closed: true })).closed).toEqual([{ id, name: "Juno", text, closedAt: at(20), how: "ended" }])
    const restate = { op: "add", about: { person: "juno" }, kind: "limit", text, secret: false, evidence: ev(again) }
    // The words it was first set in are older than its end, so reading them again doesn't bring it back.
    await reflect(friends, living, { room: ROOM, now: later, proposals: [{ ...restate, evidence: ev(first) }] })
    expect((await living.getImpressions({ person: "juno" })).filter((i) => i.text === text)).toHaveLength(1)
    expect(await reflect(friends, living, { room: ROOM, now: later, proposals: [restate] })).toMatchObject({ applied: { added: 1 }, rejected: [] })
    const saved = (await living.getImpressions({ person: "juno" })).filter((i) => i.text === text)
    expect(saved).toHaveLength(2)
    expect(saved.filter((i) => !i.validUntil)).toHaveLength(1)
  })

  it("keeps a limit someone else set in the same words when only one of them lifted theirs (#1103)", async () => {
    const text = "Leave the shed until the paint dries"
    await correctImpression(friends, living, { about: { person: "juno" }, kind: "limit", text, askedBy: "theo", now: T0 })
    const [set] = await living.getImpressions({ person: "juno" })
    await say([{ type: "message", from: "juno", text, at: at(15) }, { type: "message", from: "theo", text: "The paint is dry", at: at(20) }])
    const [hers, dry] = (await living.getRoom(ROOM))!.observations.slice(-2).map((o) => o.id)
    const r = await reflect(friends, living, { room: ROOM, now: later, proposals: [{ op: "end", impressions: [set.id], evidence: ev(dry) }, { op: "add", about: { person: "juno" }, kind: "limit", text, evidence: ev(hers) }] })
    expect(r).toMatchObject({ applied: { ended: 1, added: 1 }, rejected: [] })
    expect((await living.getImpressions({ person: "juno" })).filter((i) => i.text === text && !i.over)).toHaveLength(1)
  })

  it("doesn't bring back a follow-up from the same words once its day went by, but does when it comes up again (#1103)", async () => {
    const add = { op: "add", about: { person: "juno" }, kind: "follow_up", text: "Ask about the stage", dueAt: "2026-12-21", evidence: ev("o2") }
    await reflect(friends, living, { room: ROOM, now: T0, proposals: [add] })
    const saved = await living.getImpressions({ person: "juno" })
    await reflect(friends, living, { room: ROOM, now: days(6), proposals: [add] })
    expect(await living.getImpressions({ person: "juno" })).toEqual(saved)
    expect((await keepUp(friends, living, { now: days(6) })).followUps).toEqual([])
    await reflect(friends, living, { room: ROOM, now: days(6), proposals: [{ ...add, dueAt: "2026-12-28", evidence: ev("o4") }] })
    expect((await keepUp(friends, living, { now: days(6) })).followUps).toMatchObject([{ text: "Ask about the stage", dueAt: "2026-12-28T00:00:00.000Z" }])
  })

  it("lists what is over until the next deep pass lets it go, and starts afresh when it begins again", async () => {
    const a = await norm({ room: ROOM }, "No rehearsals", "o1")
    const b = await norm({ room: ROOM }, "The lights stay off", "o3")
    // This one ran out on the day it was given: nobody said anything is over, so it is no reason to end more.
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "norm", text: "Rings first", until: "2026-12-21T00:00:00Z", now: T0 })
    await over()
    await correctImpression(friends, living, { about: { person: "sam" }, kind: "norm", text: "Elsewhere", now: T0 })
    const end = [{ op: "end", impressions: [a], evidence: ev("o5") }]
    await reflect(friends, living, { room: ROOM, now: later, proposals: end })
    // Over is over: it can't be ended, confirmed or merged again, and saying it anew makes a new one.
    const again = await reflect(friends, living, {
      room: ROOM,
      now: later,
      proposals: [...end, { op: "confirm", impression: a, evidence: ev("o5") }, { op: "merge", impressions: [a, b] }, { op: "add", about: { room: ROOM }, kind: "norm", text: "No rehearsals", evidence: ev("o6") }],
    })
    expect(again).toMatchObject({ applied: { added: 1, ended: 0, confirmed: 0, merged: 0 }, rejected: [{ index: 0 }, { index: 1 }, { index: 2 }] })
    expect((await living.getImpressions({ room: ROOM })).filter((i) => i.text === "No rehearsals")).toHaveLength(2)

    await correctImpression(friends, living, { about: { room: ROOM }, kind: "norm", text: "Texts only", until: "2026-12-30", evidence: { room: ROOM, observationId: "o4" }, now: T0 })
    const { think, asked } = lane([])
    await reflect(friends, living, { now: later }, think)
    const section = asked[0].prompt.split("# Already over")[1].split("# Observations")[0]
    expect(section).toContain(`about room ${JSON.stringify(ROOM)}: No rehearsals (over: {"room":${JSON.stringify(ROOM)},"observationId":"o5"`)
    expect(asked[0].prompt).not.toContain("Rings first")
    expect(asked[0].prompt).toContain('Texts only (from "no emojis please", said 2026-12-20T16:00Z, holds until 2026-12-31T00:00:00.000Z)')
    expect((await living.getImpressions({ room: ROOM })).filter((i) => i.text === "No rehearsals")).toHaveLength(1)
    await say([{ type: "message", from: "juno", text: "Morning", at: days(1.6).toISOString() }], days(1.7))
    await reflect(friends, living, { room: ROOM, now: days(1.7) }, think)
    expect(asked[1].prompt).not.toContain("# Already over")
  })

  it("never lets old words end something newer, and ends what hasn't started", async () => {
    await over()
    const again = await norm({ room: ROOM }, "No rehearsals", "o6")
    const plan = await correctImpression(friends, living, { about: { room: ROOM }, kind: "norm", text: "No calls", askedBy: "juno", from: "2026-12-25", now: T0 })
    const planned = plan.ok && "after" in plan ? plan.after.id : ""
    const r = await reflect(friends, living, { room: ROOM, now: later, proposals: [{ op: "end", impressions: [again], evidence: ev("o5") }, { op: "end", impressions: [planned], evidence: ev("o6") }] })
    expect(r).toMatchObject({ applied: { ended: 1 }, rejected: [{ index: 0, reason: `${again} began after those words, so they can't end it` }] })
    const calls = await perceive(friends, living, { room: ROOM, now: days(6) })
    expect(calls.ok && calls.text).not.toContain("No calls")
  })

  it("keeps the first words it came from, and who said it when it is merged", async () => {
    const guess = await norm({ room: ROOM }, "Quiet evenings", "o1")
    const told = await correctImpression(friends, living, { about: { room: ROOM }, kind: "norm", text: "No noise at night", askedBy: "theo", now: T0 })
    const said = told.ok && "after" in told ? told.after.id : ""
    await say(Array.from({ length: 9 }, (_, i) => ({ type: "message" as const, from: "juno", text: `Hush ${i}`, at: at(10 + i) })), days(0.5))
    await reflect(friends, living, { room: ROOM, now: days(0.5), proposals: [
      { op: "confirm", impression: guess, evidence: Array.from({ length: 9 }, (_, i) => ev(`o${5 + i}`)[0]) },
      { op: "merge", impressions: [guess, said] },
    ] })
    const [merged] = await living.getImpressions({ room: ROOM })
    expect(merged).toMatchObject({ basis: "stated", saidBy: "theo" })
    expect(merged.evidence).toHaveLength(8)
    expect(merged.evidence[0].quote).toBe("I'm auditioning for a play on Friday")
    expect(merged.evidence.at(-1)!.quote).toBe("Hush 8")
  })

  it("leaves words from a room it isn't reading out of the brief", async () => {
    await observe(friends, living, { room: { id: "theo-1to1", name: "Theo", kind: "direct" }, events: [{ type: "message", from: "theo", text: "Between us, no visitors while I pack", at: at(5) }], now: T0 })
    const add = { op: "add", about: { person: "theo" }, kind: "norm", evidence: [{ room: "theo-1to1", observationId: "o1" }] }
    await reflect(friends, living, { room: "theo-1to1", now: T0, proposals: [{ ...add, text: "Takes no visitors" }, { ...add, text: "Sees nobody" }] })
    await observe(friends, living, { room: { id: "theo-1to1", kind: "direct" }, events: [{ type: "message", from: "theo", text: "Between us, all packed", at: at(9) }], now: T0 })
    const sees = (await living.getImpressions({ person: "theo" })).find((i) => i.text === "Sees nobody")!.id
    await reflect(friends, living, { room: "theo-1to1", now: days(0.1), proposals: [{ op: "end", impressions: [sees], evidence: [{ room: "theo-1to1", observationId: "o2" }] }] })
    const { think, asked } = lane([])
    await reflect(friends, living, { room: ROOM, now: later }, think)
    expect(asked[0].prompt).toContain("Takes no visitors")
    expect(asked[0].prompt).not.toContain("Between us")
    await reflect(friends, living, { now: later }, think)
    expect(asked[1].prompt).toContain("Between us, no visitors while I pack")
    expect(asked[1].prompt).toContain("Sees nobody (over: ")
  })
})
