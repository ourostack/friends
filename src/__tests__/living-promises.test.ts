// What the agent said it would do, and what comes round again (#1098).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { AGENT, FileLivingStore, askImpressions, correctImpression, keepUp, perceive, reflect } from "../index"
import { newImpression } from "../living/impressions"
import { joinImpressions, versionOf } from "../living/join"
import { agentLanding } from "../living/room-read"
import { dispatchTool } from "../mcp/dispatch"
import { FileFriendStore } from "../store-file"
import type { FriendRecord, Impression, Observation, Perception, Subject } from "../index"
import { observe } from "./_told"

vi.mock("../living/observation-id", () => import("./_numbered-observations"))

const T0 = new Date("2026-12-20T16:00:00.000Z")
const ROOM = "group:potters"
const HERE = { room: ROOM }
const THEO = { person: "theo" }
const day = (date: string) => new Date(`${date}T16:00:00.000Z`)
const REMIND = { op: "add", about: HERE, kind: "follow_up", text: "Remind everyone about the kiln", evidence: [{ room: ROOM, observationId: "o2" }], dueAt: "2026-12-30", everyDays: 14, promised: true }

let dir: string
let living: FileLivingStore
let friends: FileFriendStore

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "friends-promises-"))
  living = new FileLivingStore(dir)
  friends = new FileFriendStore(join(dir, "friends"))
  await friends.put("theo", { id: "theo", name: "Theo", trustLevel: "family", externalIds: [], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: T0.toISOString(), updatedAt: T0.toISOString(), schemaVersion: 1 } as FriendRecord)
  await observe(friends, living, { room: { id: ROOM, name: "Potters", kind: "group" }, now: T0, events: [
    { type: "message", from: "theo", text: "can you remind us about the kiln? don't do it again after March", at: "2026-12-20T15:00:00.000Z" },
    { type: "message", from: "agent", text: "Yes. I'll remind you all here every other Wednesday", at: "2026-12-20T15:01:00.000Z" },
  ] })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const propose = async (proposals: unknown[], now = T0) => {
  const r = await reflect(friends, living, { room: ROOM, now, proposals })
  if (!r.ok || r.status !== "reflected") throw new Error(JSON.stringify(r))
  return r
}
const inZone = (timeZone: string) => living.updateRoom(ROOM, (room) => ({ ...room!, timeZone }))
const did = async (at: string, now = new Date(at)) => {
  const [{ id }] = await saved(HERE)
  const r = await observe(friends, living, { room: { id: ROOM }, now, events: [{ type: "followed_up", from: "agent", impressionId: id, at }] })
  return [r.ok && r.closedFollowUps.length, (await saved(HERE))[0].dueAt]
}
const saved = (about: Subject) => living.getImpressions(about)
const picture = async (now = T0, room = ROOM) => {
  const p = await perceive(friends, living, { room, now })
  if (!p.ok) throw new Error(p.message)
  return p
}
const put = (about: Subject, more: Partial<Impression> & Pick<Impression, "kind" | "text">, basis: "stated" | "inferred" = "inferred") => {
  const { kind, text, ...extra } = more
  const item = newImpression({ about, kind, text, basis, evidence: [], now: T0, extra })
  return living.updateImpressions(about, (list) => [...list, item]).then(() => item)
}

describe("what the agent promised", () => {
  it("is its own to keep: a line of its own, not a norm, and still there when it's due", async () => {
    await propose([REMIND])
    const [promise] = await saved(HERE)
    expect(promise).toMatchObject({ kind: "follow_up", saidBy: AGENT, dueAt: "2026-12-30T00:00:00.000Z", everyDays: 14 })
    const line = `You promised this room (by Dec 30, then every 2 weeks): Remind everyone about the kiln (observe followed_up with impressionId ${promise.id} when done)`
    expect((await picture(day("2026-12-29"))).text.split("\n")).toContain(line)
    const p = await picture()
    expect(p.promises).toEqual([expect.objectContaining({ id: promise.id, to: "this room", dueAt: "2026-12-30T00:00:00.000Z", everyDays: 14 })])
    expect(p.roomImpressions).toEqual([])
    const asked = await askImpressions(friends, living, { about: HERE, now: T0 })
    expect(asked.ok && asked.summary).toBe("you promised, by Dec 30, then every 2 weeks: Remind everyone about the kiln")
    // A late one says so, and one due months away hasn't faded by then.
    expect((await picture(day("2027-01-02"))).text).toContain("(was due Dec 30, then every 2 weeks)")
    await propose([{ ...REMIND, text: "Book the summer kiln", dueAt: "2028-06-01T09:00:00Z", everyDays: undefined }])
    expect((await picture(day("2028-06-01"))).promises.map((x) => x.text)).toContain("Book the summer kiln")
    expect((await keepUp(friends, living, { now: day("2026-12-29") })).text).toContain("You promised Potters by 2026-12-30, then every 2 weeks: Remind everyone about the kiln")
  })

  it("needs the agent's own words, and keeps no plan's", async () => {
    await propose([{ ...REMIND, evidence: [{ room: ROOM, observationId: "o1" }] }, { ...REMIND, text: "Ask how the kiln went", promised: undefined }])
    expect((await saved(HERE)).map((item) => item.saidBy)).toEqual([undefined, undefined])
    expect((await picture()).promises).toEqual([])
  })

  it("moves on to its next date when done, early or late, and closes when it happens once", async () => {
    await propose([REMIND, { ...REMIND, text: "Send the photos", dueAt: undefined, everyDays: 14 }])
    const [remind, photos] = await saved(HERE)
    expect(photos).not.toHaveProperty("everyDays")
    const done = async (now: Date, id = remind.id) => {
      const r = await observe(friends, living, { room: { id: ROOM }, now, events: [{ type: "followed_up", from: "agent", impressionId: id, at: now.toISOString() }] })
      expect(r).toMatchObject({ closedFollowUps: [id] })
      return (await saved(HERE)).find((item) => item.id === id)!
    }
    expect((await picture()).promises.map((x) => x.text)).toEqual(["Remind everyone about the kiln", "Send the photos"])
    expect(await done(day("2026-12-29"))).toMatchObject({ dueAt: "2027-01-13T00:00:00.000Z" })
    const late = await done(day("2027-02-11"))
    expect(late).toMatchObject({ dueAt: "2027-02-24T00:00:00.000Z" })
    expect(late.doneAt).toBeUndefined()
    expect((await done(day("2027-02-12"), photos.id)).doneAt).toBeDefined()
    // Reading the old words again doesn't bring back a time already done; a later date moves it.
    await propose([REMIND], day("2027-02-12"))
    expect((await saved(HERE)).find((item) => item.id === remind.id)).toMatchObject({ dueAt: "2027-02-24T00:00:00.000Z", everyDays: 14 })
    await propose([{ ...REMIND, dueAt: "2027-03-03" }], day("2027-02-12"))
    expect((await saved(HERE)).find((item) => item.id === remind.id)).toMatchObject({ dueAt: "2027-03-03T00:00:00.000Z" })
  })

  it("counts the day where they are, once for each time done, from when it was done", async () => {
    await inZone("America/Los_Angeles")
    await propose([{ ...REMIND, everyDays: 1 }])
    // 8 in the evening of the 30th there is already the 31st in UTC.
    expect(await did("2026-12-31T04:00:00.000Z")).toEqual([1, "2026-12-31T00:00:00.000Z"])
    expect(await did("2026-12-31T04:05:00.000Z")).toEqual([0, "2026-12-31T00:00:00.000Z"])
    expect(await did("2027-01-01T03:00:00.000Z", day("2027-01-05"))).toEqual([1, "2027-01-01T00:00:00.000Z"])
  })

  it("keeps a time at midnight in UTC apart from a day", async () => {
    await inZone("America/New_York")
    await propose([{ ...REMIND, dueAt: "2026-12-30T19:00:00-05:00", everyDays: 1 }])
    expect((await picture(day("2026-12-30"))).text).toContain("(by Dec 30, then every day)")
    expect((await keepUp(friends, living, { now: day("2026-12-29") })).text).toContain("by 2026-12-30, then every day")
    expect(await did("2026-12-31T00:05:00.000Z")).toEqual([1, "2027-01-01T00:00:00Z"])
    await propose([{ ...REMIND, text: "Order clay", dueAt: "2026-12-30T00:00:00.000Z" }])
    expect((await picture(day("2026-12-29"))).text).toContain("(by Dec 30, then every 2 weeks): Order clay")
  })

  it("counts the day where the people in the room are when the room states none", async () => {
    await friends.put("pia", { ...(await friends.get("theo"))!, id: "pia", name: "Pia" })
    const says = (from: string, timeZone: string) => observe(friends, living, { room: { id: `chat:${from}`, kind: "direct" }, now: T0, events: [{ type: "message", from, text: "hi", timeZone, at: T0.toISOString() }] })
    await says("theo", "America/Los_Angeles")
    await says("pia", "Europe/London")
    // Pia only gets a message; Theo wrote last, so the room keeps his time.
    await observe(friends, living, { room: { id: ROOM }, now: T0, events: [{ type: "message", from: "agent", to: ["pia"], text: "Hello Pia", at: "2026-12-20T14:00:00.000Z" }] })
    await propose([{ ...REMIND, everyDays: 1 }])
    expect(await did("2026-12-31T04:00:00.000Z")).toEqual([1, "2026-12-31T00:00:00.000Z"])
    await put(HERE, { kind: "follow_up", text: "Unload the kiln", saidBy: AGENT, dueAt: "2026-12-31T05:00:00Z" }, "stated")
    await put(HERE, { kind: "norm", text: "Pottery night", dueAt: "2026-12-24T00:00:00.000Z", everyDays: 14 })
    expect((await picture(new Date("2026-12-25T01:00:00.000Z"))).text).toContain("Pottery night (next Dec 24,")
    const asked = await askImpressions(friends, living, { about: HERE, now: new Date("2026-12-25T01:00:00.000Z") })
    expect(asked.ok && asked.summary).toContain("Pottery night (next Dec 24,")
    expect((await keepUp(friends, living, { now: day("2026-12-30") })).text).toContain("by 2026-12-30: Unload the kiln")
    // Nothing says where a room nobody has written in is, so its day is UTC's.
    await put({ room: "group:new" }, { kind: "follow_up", text: "Say hello", saidBy: AGENT, dueAt: "2026-12-31T05:00:00Z" }, "stated")
    expect((await keepUp(friends, living, { now: day("2026-12-30") })).text).toContain("You promised group:new by 2026-12-31: Say hello")
  })

  it("doesn't come back on a day already done, though it can be moved to one before the next", async () => {
    await inZone("America/New_York")
    await propose([REMIND])
    const says = (text: string, at: string) => observe(friends, living, { room: { id: ROOM }, now: new Date(at), events: [{ type: "message", from: "theo", text, at }] })
    await says("so Wednesday, right?", "2026-12-28T15:00:00.000Z")
    await says("after Wednesday's, do the next one on the 11th", "2026-12-29T15:00:00.000Z")
    // Done a day early, which settles Wednesday's.
    expect(await did("2026-12-29T16:00:00.000Z")).toEqual([1, "2027-01-13T00:00:00.000Z"])
    const again = (dueAt: string, observationId: string) => propose([{ ...REMIND, dueAt, evidence: [{ room: ROOM, observationId }] }], day("2026-12-31"))
    await again("2026-12-30", "o3")
    expect(await saved(HERE)).toMatchObject([{ dueAt: "2027-01-13T00:00:00.000Z", lastDueAt: "2026-12-30T00:00:00.000Z" }])
    // The same evening, which is the next day in UTC.
    await again("2026-12-30T20:00:00-05:00", "o4")
    expect(await saved(HERE)).toMatchObject([{ dueAt: "2027-01-13T00:00:00.000Z" }])
  })

  it("moves for words from before it was last done, and a merge keeps what was done", async () => {
    await propose([REMIND])
    await observe(friends, living, { room: { id: ROOM }, now: day("2026-12-29"), events: [{ type: "message", from: "theo", text: "after Wednesday's, do the next one on the 11th", at: "2026-12-29T15:00:00.000Z" }] })
    await did("2026-12-30T16:00:00.000Z")
    await propose([{ ...REMIND, dueAt: "2027-01-11", evidence: [{ room: ROOM, observationId: "o3" }] }], day("2026-12-31"))
    const [promise] = await saved(HERE)
    expect(promise).toMatchObject({ dueAt: "2027-01-11T00:00:00.000Z", lastDueAt: "2026-12-30T00:00:00.000Z" })
    const plan = await put(HERE, { kind: "follow_up", text: "Bring up the kiln" })
    await living.updateImpressions(HERE, (list) => list.map((item) => (item.id === plan.id ? { ...item, id: "i-0" } : item)))
    await propose([{ op: "merge", impressions: [promise.id, "i-0"] }], day("2026-12-31"))
    expect(await saved(HERE)).toMatchObject([{ id: "i-0", dueAt: "2027-01-11T00:00:00.000Z", lastDueAt: "2026-12-30T00:00:00.000Z" }])
  })

  it("is brought forward by newer words", async () => {
    await propose([REMIND])
    await observe(friends, living, { room: { id: ROOM }, now: T0, events: [{ type: "message", from: "theo", text: "make it Monday the 28th", at: "2026-12-20T15:30:00.000Z" }] })
    await propose([{ ...REMIND, dueAt: "2026-12-28", evidence: [{ room: ROOM, observationId: "o3" }] }])
    expect(await saved(HERE)).toMatchObject([{ saidBy: AGENT, dueAt: "2026-12-28T00:00:00.000Z" }])
  })

  it("stays called off when another copy had only done it once", () => {
    const first = newImpression({ about: HERE, kind: "follow_up", text: REMIND.text, basis: "stated", evidence: [], now: T0, extra: { saidBy: AGENT, dueAt: "2026-12-30T00:00:00.000Z", everyDays: 14 } })
    const moved = { ...first, dueAt: "2027-01-13T00:00:00.000Z", past: [versionOf(first)] }
    const doneAt = day("2026-12-30").toISOString()
    const after = (close: Partial<Impression>, change: Partial<Impression> = {}) => joinImpressions([{ ...moved, ...change }, { ...first, doneAt, ...close }]).impressions
    expect(after({ overtakenBy: "o9" })).toMatchObject([{ dueAt: moved.dueAt, doneAt, overtakenBy: "o9" }])
    expect(after({ ruledOutBy: "i-9" })).toMatchObject([{ doneAt, ruledOutBy: "i-9" }])
    // Said again on the other copy, but before it was called off here.
    expect(after({ overtakenBy: "o9" }, { saidAt: "2026-12-30T15:00:00.000Z" })).toMatchObject([{ doneAt, overtakenBy: "o9" }])
    for (const [close, change] of [[{}, {}], [{ overtakenBy: "o9" }, { saidAt: "2026-12-30T17:00:00.000Z" }], [{ overtakenBy: "o9" }, { text: "Remind everyone about the glaze" }]]) {
      const [open] = after(close, change)
      expect(open.doneAt).toBeUndefined()
    }
  })

  it("needs no date, and two plans keep the one they have", async () => {
    await propose([{ ...REMIND, dueAt: undefined, everyDays: undefined }])
    const asked = await askImpressions(friends, living, { about: HERE, now: T0 })
    expect(asked.ok && asked.summary).toBe("you promised: Remind everyone about the kiln")
    const plans = [await put(THEO, { kind: "follow_up", text: "Ask about Lisbon", dueAt: "2026-12-25T00:00:00.000Z" }), await put(THEO, { kind: "follow_up", text: "Ask how the trip was" })]
    await propose([{ op: "merge", impressions: plans.map((plan) => plan.id) }])
    expect((await saved(THEO)).map((item) => item.dueAt)).toEqual(["2026-12-25T00:00:00.000Z"])
  })

  it("isn't dropped or merged into something else, and a plan merged with it is still promised", async () => {
    const plan = await put(HERE, { kind: "follow_up", text: "Bring up the kiln", dueAt: "2026-12-25T00:00:00.000Z" })
    const norm = await put(HERE, { kind: "norm", text: "Kiln reminders go here" })
    await propose([REMIND])
    const promise = (await saved(HERE)).find((item) => item.saidBy === AGENT)!
    expect(await propose([{ op: "drop", impression: promise.id }, { op: "merge", impressions: [promise.id, norm.id] }])).toMatchObject({
      applied: { dropped: 0, merged: 0 },
      rejected: [{ reason: expect.stringContaining("something you promised stays") }, { reason: expect.stringContaining("only with another follow_up") }],
    })
    await propose([{ op: "merge", impressions: [plan.id, promise.id], text: REMIND.text }])
    const [merged] = (await saved(HERE)).filter((item) => item.kind === "follow_up")
    expect(merged).toMatchObject({ saidBy: AGENT, dueAt: "2026-12-30T00:00:00.000Z", everyDays: 14 })
    await observe(friends, living, { room: { id: ROOM }, now: T0, events: [{ type: "overtaken", from: "agent", impressionId: merged.id, text: "the kiln is sold", at: T0.toISOString() }] })
    expect(await propose([{ op: "drop", impression: merged.id }])).toMatchObject({ applied: { dropped: 1 } })
  })

  it("stays promised, and due when it was, in new words", async () => {
    await propose([REMIND, { ...REMIND, text: "Ask about the glaze", promised: undefined, everyDays: undefined }])
    for (const item of await saved(HERE)) await correctImpression(friends, living, { about: HERE, replaces: item.id, text: `${item.text} please`, now: T0 })
    const now = await saved(HERE)
    expect(now.map((item) => [item.text, item.saidBy, item.dueAt, item.everyDays])).toEqual([
      ["Remind everyone about the kiln please", AGENT, "2026-12-30T00:00:00.000Z", 14],
      ["Ask about the glaze please", undefined, "2026-12-30T00:00:00.000Z", undefined],
    ])
  })

  it("names whom it is for", async () => {
    const dueAt = T0.toISOString()
    await put(THEO, { kind: "follow_up", text: "Find his bowl", saidBy: AGENT, dueAt }, "stated")
    expect((await picture()).text).toMatch(/You promised Theo \(by Dec 20\): Find his bowl \(observe/)
    for (const [room, name, to] of [["chat:1", undefined, "this chat"], ["chat:2", "Theo's chat", "Theo's chat"]] as const) {
      await observe(friends, living, { room: { id: room, kind: "direct", ...(name ? { name } : {}) }, now: T0, events: [{ type: "message", from: "theo", text: "hi", at: T0.toISOString() }] })
      await put({ room }, { kind: "follow_up", text: "Send the recipe", saidBy: AGENT, dueAt }, "stated")
      expect((await picture(T0, room)).text).toMatch(new RegExp(`You promised ${to} \\(by Dec 20\\): Send the recipe`))
    }
  })
})

describe("what comes round again", () => {
  it("shows its next date, today's until the day is over", async () => {
    const o1 = [{ room: ROOM, observationId: "o1" }]
    await propose([
      { op: "add", about: THEO, kind: "works_on", text: "Pottery every other Thursday", topic: "pottery", evidence: o1, dueAt: "2026-12-24", everyDays: 14 },
      { op: "add", about: HERE, kind: "norm", text: "Stand-up each morning", evidence: o1, dueAt: "2026-12-21T09:00:00Z", everyDays: 1 },
      { op: "add", about: HERE, kind: "norm", text: "Clean up on Fridays", evidence: o1, dueAt: "2026-12-25", everyDays: 7 },
      { op: "add", about: HERE, kind: "norm", text: "No glitter", evidence: o1, dueAt: "2026-12-25" },
      ...[0, 1.5, 400].map((everyDays) => ({ op: "add", about: THEO, kind: "matters", text: `every ${everyDays}`, evidence: o1, dueAt: "2026-12-24", everyDays })),
      { op: "add", about: THEO, kind: "trait", text: "tidy", evidence: o1, dueAt: "2026-12-24", everyDays: 7 },
    ])
    expect((await saved(THEO)).filter((item) => item.dueAt).map((item) => item.text)).toEqual(["Pottery every other Thursday"])
    expect((await picture()).text).toContain("Pottery every other Thursday (next Dec 24, then every 2 weeks)")
    expect((await picture(day("2027-01-07"))).text).toContain("(next Jan 7, then every 2 weeks)")
    const later = await picture(day("2027-01-08"))
    expect(later.text).toContain("(next Jan 21, then every 2 weeks)")
    expect(later.text).toContain("Clean up on Fridays (next Jan 8, then every week)")
    expect(later.text).toMatch(/Stand-up each morning \(next Jan [89], then every day\)/)
    const rules = await askImpressions(friends, living, { about: HERE, now: day("2027-01-08") })
    expect(rules.ok && rules.summary.split("\n").filter((rule) => rule.includes("No glitter") && !rule.includes("next"))).toHaveLength(1)
    const asked = await askImpressions(friends, living, { about: THEO, topic: "pottery", now: T0 })
    expect(asked.ok && asked.summary).toContain("always: Pottery every other Thursday (next Dec 24, then every 2 weeks)")
  })

  it("is today's until the day is over where it happens", async () => {
    await inZone("America/Los_Angeles")
    const o1 = [{ room: ROOM, observationId: "o1" }]
    await propose([
      { op: "add", about: HERE, kind: "norm", text: "Pottery night", evidence: o1, dueAt: "2026-12-24", everyDays: 14 },
      { op: "add", about: THEO, kind: "works_on", text: "Morning stand-up", evidence: o1, dueAt: "2026-12-21T09:00:00Z", everyDays: 1 },
    ])
    expect((await picture(new Date("2026-12-25T01:00:00.000Z"))).text).toContain("Pottery night (next Dec 24,")
    const asked = await askImpressions(friends, living, { about: HERE, now: new Date("2026-12-25T09:00:00.000Z") })
    expect(asked.ok && asked.summary).toContain("Pottery night (next Jan 7,")
    expect((await picture(new Date("2027-01-08T08:00:00.000Z"))).text).toContain("Morning stand-up (next Jan 8,")
  })

  it("keeps a merged one's date only where it means something", async () => {
    const a = await put(HERE, { kind: "norm", text: "Kiln day" })
    const b = await put(HERE, { kind: "norm", text: "The kiln runs on Wednesdays", dueAt: "2026-12-23T00:00:00.000Z", everyDays: 7 })
    await propose([{ op: "merge", impressions: [a.id, b.id] }])
    expect(await saved(HERE)).toMatchObject([{ dueAt: "2026-12-23T00:00:00.000Z", everyDays: 7 }])
  })

  it("tells the pass when each is due", async () => {
    await propose([REMIND])
    await put(HERE, { kind: "norm", text: "Kiln day", dueAt: "2026-12-23T00:00:00.000Z", everyDays: 7 })
    await put(HERE, { kind: "follow_up", text: "Ask about the glaze", dueAt: "2026-12-28T00:00:00.000Z" })
    const r = await reflect(friends, living, { depth: "deep", now: T0 })
    const prompt = r.ok && r.status === "needs_thought" ? r.prompt : ""
    expect(prompt).toMatch(/follow_up, promised by you, strength 0\.90: Remind everyone about the kiln \[due 2026-12-30T00:00:00\.000Z, every 14 days\]/)
    expect(prompt).toContain("Kiln day [from 2026-12-23T00:00:00.000Z, every 7 days]")
    expect(prompt).toContain("Ask about the glaze [due 2026-12-28T00:00:00.000Z]")
  })

  it("makes a new version only for what repeats, so copies keep the ones they have", async () => {
    const plain = newImpression({ about: HERE, kind: "norm", text: "Kiln day", basis: "inferred", evidence: [], now: T0 })
    expect(versionOf({ ...plain, everyDays: undefined })).toBe(versionOf(plain))
    expect(versionOf({ ...plain, everyDays: 7 })).not.toBe(versionOf(plain))
  })
})

describe("what the picture says", () => {
  it("shows a plan an older version saved as said outright as a guess, and lets a pass drop it", async () => {
    const old = await put(THEO, { kind: "follow_up", text: "Ask how Lisbon was" }, "stated")
    const p = await picture()
    expect(p.text).toContain("Ask how Lisbon was")
    expect(p.text).not.toContain("said outright: Ask how Lisbon was")
    expect(await propose([{ op: "drop", impression: old.id }])).toMatchObject({ applied: { dropped: 1 } })
  })

  it("names a limit's topic when its words don't, and the day it was said", async () => {
    const limit = async (topic: string) => {
      const r = await correctImpression(friends, living, { about: THEO, kind: "limit", text: "Don't do it again", topic, secret: false, now: T0 })
      return r.ok && "saved" in r ? r.saved : ""
    }
    expect(await limit("reminders")).toContain(`limit on reminders, in their words: "Don't do it again"`)
    expect(await limit("again")).toContain(`limit, in their words: "Don't do it again"`)
    const item = await put(THEO, { kind: "trait", text: "patient", saidAt: "2026-12-01T00:00:00.000Z" })
    const asked = await askImpressions(friends, living, { about: THEO, now: T0 })
    expect(asked.ok && asked.impressions.find((x) => x.id === item.id)!.lastConfirmedAt).toBe("2026-12-01T00:00:00.000Z")
  })

  it("gives a last day as they said it, also for someone who isn't here", async () => {
    await friends.put("pia", { ...(await friends.get("theo"))!, id: "pia", name: "Pia" })
    for (const from of ["theo", "pia"]) await observe(friends, living, { room: { id: `chat:${from}`, kind: "direct" }, now: T0, events: [{ type: "message", from, text: "hi", timeZone: "America/Los_Angeles", at: T0.toISOString() }] })
    await correctImpression(friends, living, { about: THEO, kind: "limit", text: "No calls until the 29th", until: "2026-12-29", secret: false, now: T0 })
    await put(THEO, { kind: "follow_up", text: "Ask about calls" })
    expect((await keepUp(friends, living, { now: T0 })).text).toContain("until Dec 29:")
    await put({ person: "pia" }, { kind: "whereabouts", text: "at the lake", saidBy: "theo", validUntil: "2026-12-30T08:00:00.000Z" }, "stated")
    await observe(friends, living, { room: { id: ROOM }, now: T0, events: [{ type: "message", from: "theo", text: "Is Pia home?", at: T0.toISOString() }] })
    expect((await picture()).text).toContain("at the lake, until Dec 29")
  })

  it("takes a location to be as old as it says", async () => {
    await put(THEO, { kind: "whereabouts", text: "at the office", saidBy: "theo" }, "stated")
    const now = new Date("2026-12-20T17:00:00.000Z")
    await observe(friends, living, { room: { id: ROOM }, now, events: [{ type: "message", from: "theo", text: "[shared location: 37.3347,-122.0090 ±3m, at 2026-12-20T15:00:00Z]", at: now.toISOString() }] })
    const { text } = await picture(now)
    expect(text).toContain("at the office")
    expect(text).not.toContain("shared their location near")
  })

  it("counts one wait for several messages in a row in the usual reply time", () => {
    const at = (minute: number) => new Date(T0.getTime() + minute * 60_000).toISOString()
    const said = (minute: number, from: string): Observation => ({ id: `m${minute}`, type: "message", from, text: "x", at: at(minute) })
    const log = [said(0, "agent"), said(1, "agent"), said(2, "agent"), said(602, "theo"), said(610, "agent"), said(611, "theo"), said(620, "agent"), said(621, "theo")]
    expect(agentLanding(log, "Fern", "direct").medianReplySeconds).toBe(60)
  })
})

describe("a picture that stays short", () => {
  /** What the calls named in a line answer, by kind. */
  const listed = async (line: string, kind: Impression["kind"]) => {
    const counts: [said: number | undefined, found: number][] = []
    for (const [, which, id, said] of line.matchAll(/(room|person) "([^"]+)"(?: \((\d+)\))?/g)) {
      const asked = await askImpressions(friends, living, { about: which === "room" ? { room: id } : { person: id }, now: T0 })
      if (!asked.ok) throw new Error(asked.message)
      counts.push([said ? Number(said) : undefined, asked.impressions.filter((item) => item.kind === kind).length])
    }
    return counts
  }

  // Ari 2026-12-31: about 20k tokens in all before a person's first word; this is the picture's share; guess.
  it("keeps 80 norms and 20 promises under 2,500 characters, each one shown or counted", async () => {
    const many = (about: Subject, items: Impression[]) => living.updateImpressions(about, (list) => [...list, ...items])
    await many(HERE, Array.from({ length: 80 }, (_, i) => newImpression({ about: HERE, kind: "norm", text: `Kiln rule ${i} is how this room does it, as people here have said`, basis: i < 10 ? "stated" : "inferred", evidence: [], now: T0, extra: { strength: i < 10 ? 0.9 : i < 30 ? 0.5 : 0.2 } })))
    for (const about of [HERE, THEO]) await many(about, Array.from({ length: 10 }, (_, i) => newImpression({ about, kind: "follow_up", text: `Bring glaze number ${i} to the studio`, basis: "stated", evidence: [], now: T0, extra: { saidBy: AGENT, ...(i < 6 ? { dueAt: new Date(T0.getTime() - i * 3_600_000).toISOString() } : i < 8 ? { dueAt: "2027-02-01T00:00:00.000Z" } : {}) } })))
    await put(HERE, { kind: "limit", text: "don't post photos of Theo's work", saidBy: "theo", secret: false }, "stated")
    const p = await picture()
    const lines = p.text.split("\n")
    expect(p.text.length).toBeLessThan(2500)
    expect([p.norms.length, p.promises.length]).toEqual([80, 20])

    expect(lines.filter((l) => l.startsWith("Norm ("))).toHaveLength(4)
    const norms = lines.find((l) => l.includes("more norms"))!
    expect(norms).toBe(`76 more norms (6 strong, 20 likely, 50 faint): call impressions with room "${ROOM}".`)
    expect(await listed(norms, "norm")).toEqual([[undefined, 80]])

    const shown = lines.filter((l) => l.startsWith("You promised"))
    expect(shown).toHaveLength(8)
    expect(shown.every((l) => p.promises.some(({ id }) => l.includes(id)))).toBe(true)
    const more = lines.find((l) => l.includes("more promises"))!
    expect(more).toMatch(/^12 more promises, 4 of them due: call impressions with /)
    const counts = await listed(more, "follow_up")
    expect(counts.reduce((sum, [said]) => sum + said!, 0)).toBe(12)
    expect(counts.reduce((sum, [, found]) => sum + found, 0)).toBe(20)
  })

  it("shows a faint norm someone said outright, and counts one you only think you saw", async () => {
    await put(HERE, { kind: "norm", text: "Photos go in the album", strength: 0.2 }, "stated")
    await put(HERE, { kind: "norm", text: "People are brief on Mondays" })
    const { text } = await picture()
    expect(text).toContain("Norm (faint, said outright: Photos go in the album)")
    expect(text).not.toContain("brief on Mondays")
    expect(text).toContain(`1 more norm (1 faint): call impressions with room "${ROOM}".`)
  })

  it("always shows a limit set for the room, however much else is known about it", async () => {
    for (let i = 0; i < 5; i++) await put(HERE, { kind: "trait", text: `Loud on day ${i}`, strength: 0.95 }, "stated")
    await put(HERE, { kind: "limit", text: "don't post photos of my work", saidBy: "theo", secret: false, strength: 0.5 }, "stated")
    const { text } = await picture()
    expect(text).toContain("don't post photos of my work")
    expect(text.match(/Loud on day/g)).toHaveLength(4)
  })

  it("counts what you only think of the room, and keeps what is likely, said outright or a limit", async () => {
    for (let i = 0; i < 3; i++) await put(HERE, { kind: "trait", text: `Hums song ${i}` })
    await put(HERE, { kind: "trait", text: "Works late", strength: 0.5 })
    await put(HERE, { kind: "trait", text: "Likes the small kiln", strength: 0.2 }, "stated")
    await put(HERE, { kind: "norm", text: "People are brief on Mondays" })
    const p = await picture()
    expect(p.text).not.toContain("Hums song")
    expect(p.text).toContain("About the room (likely: Works late)")
    expect(p.text).toContain("About the room (faint, said outright: Likes the small kiln)")
    expect(p.text).toContain(`1 more norm (1 faint) and 3 more impressions (3 faint): call impressions with room "${ROOM}".`)
    expect(p.roomImpressions).toHaveLength(4)
  })

  it("says the strongest three things about a person in a sentence each, and counts the rest", async () => {
    const known = [["Throws big bowls. Fires them twice.", 0.9], ["Met Dr. Ng at St. Ives in May", 0.8], ["Likes ash glaze! Hates lustre", 0.7], ["Hums", 0.3], ["Early riser", 0.25]] as const
    for (const [text, strength] of known) await put(THEO, { kind: "trait", text, strength })
    const p = await picture()
    const line = p.text.split("\n").find((l) => l.startsWith("Theo"))!
    expect(line).toMatch(/Throws big bowls\.…; \w+: Met Dr\. Ng at St\. Ives in May; \w+: Likes ash glaze!…$/)
    const more = p.text.split("\n").find((l) => l.includes("not shown in full"))!
    expect(more).toBe(`4 things about people not shown in full: call impressions with person "theo" (4).`)
    expect(await listed(more, "trait")).toEqual([[4, 5]])
    expect(p.members.find((m) => m.friendId === "theo")!.impressions.map((i) => i.text)).toEqual(known.slice(0, 4).map(([text]) => text))
  })

  it.each([
    ["Moved to Berlin. Works at GitHub", "Moved to Berlin."],
    ["Born in 1990. Plays the cello", "Born in 1990."],
    ["Prefers email (not chat). Hates calls", "Prefers email (not chat)."],
    ["매일 커피를 마신다. 차는 싫어한다", "매일 커피를 마신다."],
    ["毎朝走る。夜は休む", "毎朝走る。"],
    ["え！？嘘。", "え！？"],
    ["चाय पसंद है। कॉफी नहीं", "चाय पसंद है।"],
    ["likes ash glaze. hates lustre", "likes ash glaze."],
    ["Said \"come early.\" Then left", "Said \"come early.\""],
    ["Likes lists\nand tables", "Likes lists"],
  ])("shows one sentence of %j", async (text, first) => {
    await put(THEO, { kind: "trait", text })
    expect((await picture()).text).toContain(`: ${first}…\n1 thing about people not shown in full: `)
  })

  it.each([
    "Likes being asked \"how are you?\" only after noon", "Lives at no. 5 Elm Street", "Uses Yahoo! for mail", "Likes being asked \"how are you?\" (only after noon)", "「元気？」と聞かれるのが好き", "Free from Jan. 5 to Jan. 9", "Call her on ext. 12 after noon", "Likes tea... but only iced", "Eats meat excl. pork", "Works in the sales dept. but not on Fridays", "Needs 3 hrs. notice unless it's urgent", "Happy to get calls... (not before noon)", "Happy to get calls... - not before noon", "Says \"come early.\" (not before nine)", "Loves calls! 😊 but not before noon", "電話は大歓迎！（夜はだめ）", "Says \"come early.\" and means it", "Works at Acme Inc. in Cork", "Lives at 12 Oak Ave. with Ana", "Free on Tues. after noon", "Needs min. 3 days notice", "Lives in apt. 4 upstairs", "Asks \"ready?\" 5 times a day", "\"元気？\"と聞かれるのが好き", "Met Dr. Ng and J. Park at St. Ives", "1. Theo first",
  ])("never cuts one sentence: %j", async (text) => {
    await put(THEO, { kind: "trait", text })
    const p = await picture()
    expect(p.text).toContain(`: ${text}`)
    expect(p.text).not.toContain("not shown in full")
  })

  it("keeps a norm about a person whole", async () => {
    await put(THEO, { kind: "norm", text: "Write in the morning. Never on Sundays." }, "stated")
    expect((await picture()).text).toContain("Write in the morning. Never on Sundays.")
  })

  it("keeps a limit whole beside a person's other impressions", async () => {
    const words = "don't ring me before ten. Or after nine. I mean it"
    for (let i = 0; i < 4; i++) await put(THEO, { kind: "trait", text: `Fact ${i}`, strength: 0.95 })
    await put(THEO, { kind: "limit", text: words, saidBy: "theo", secret: false }, "stated")
    expect((await picture()).text).toContain(words)
  })

  // Ari 2026-12-31: about 20k tokens in all before a person's first word; this is a busy 1:1's share; guess.
  it("keeps a busy 1:1 with long messages and notes under 700 characters", async () => {
    const long = (what: string) => `${what} is how it went the last few times the kiln was lit. `.repeat(3).trim()
    await observe(friends, living, { room: { id: "r:busy", kind: "direct" }, now: T0, events: [{ type: "message", from: "theo", text: `${long("Glazing")} Can you check the cones?`, at: T0.toISOString() }] })
    for (let i = 0; i < 3; i++) await put({ room: "r:busy" }, { kind: "trait", text: long(`Evening ${i}`) })
    for (let i = 0; i < 6; i++) await put(THEO, { kind: "trait", text: long(`Habit ${i}`), strength: 0.9 })
    const p = await perceive(friends, living, { room: "r:busy", self: "Fern", now: T0 })
    if (!p.ok) throw new Error(p.message)
    expect(p.text.length).toBeLessThan(700)
  })

  it("shows what is due within a day about someone before what is stronger", async () => {
    for (let i = 0; i < 4; i++) await put(THEO, { kind: "trait", text: `Fact ${i}`, strength: 0.95 })
    await put(THEO, { kind: "follow_up", text: "ask how the glaze test went", dueAt: T0.toISOString(), strength: 0.3 })
    expect((await picture()).text).toMatch(/^Theo.*?: \w+: ask how the glaze test went \(/m)
  })

  it("counts a promise once when the room knows someone by two handles", async () => {
    await put(THEO, { kind: "follow_up", text: "Find his bowl", saidBy: AGENT }, "stated")
    await living.updateRoom(ROOM, (room) => ({ ...room!, observations: [{ ...room!.observations[0], id: "o0", from: "Theo" }, ...room!.observations] }))
    const p = await picture()
    expect(p.members.filter((m) => m.friendId === "theo")).toHaveLength(2)
    expect(p.promises).toHaveLength(1)
    expect(p.text).toContain(`1 more promise, none due within a day: call impressions with person "theo" (1).`)
  })

  it("counts a promise due later or with no day, by whom it is for", async () => {
    await put(HERE, { kind: "follow_up", text: "Book the kiln", saidBy: AGENT, dueAt: "2026-12-24T00:00:00.000Z" }, "stated")
    await put(THEO, { kind: "follow_up", text: "Find his bowl", saidBy: AGENT }, "stated")
    const { text } = await picture()
    expect(text).not.toContain("You promised")
    expect(text).toContain(`2 more promises, none due within a day: call impressions with room "${ROOM}" (1) and person "theo" (1).`)
  })
})

describe("the picture in parts, for a turn with no room for all of it", () => {
  const split = async (said: string) => {
    await observe(friends, living, { room: { id: "imessage:theo", kind: "direct" }, now: T0, events: [{ type: "message", from: "theo", text: said, at: T0.toISOString() }] })
    await put({ room: "imessage:theo" }, { kind: "norm", text: "One emoji at most" }, "stated")
    await put({ room: "imessage:theo" }, { kind: "limit", text: "no photos here", saidBy: "theo", secret: false }, "stated")
    await put({ room: "imessage:theo" }, { kind: "trait", text: "Lively after six", strength: 0.9 })
    await put({ room: "imessage:theo" }, { kind: "follow_up", text: "The glaze arrives", dueAt: new Date(T0.getTime() + 3_600_000).toISOString(), strength: 0.9 })
    await put(THEO, { kind: "trait", text: "Throws big bowls", strength: 0.9 })
    await put(THEO, { kind: "follow_up", text: "Opens his show", dueAt: new Date(T0.getTime() + 3_600_000).toISOString(), strength: 0.3 })
    await put(THEO, { kind: "norm", text: "Write in the morning" }, "stated")
    await put(THEO, { kind: "limit", text: "don't ring before ten", saidBy: "theo", secret: false }, "stated")
    await put(THEO, { kind: "whereabouts", text: "At the kiln", saidBy: "theo" }, "stated")
    const asked = async (parts?: boolean) => await perceive(friends, living, { room: "imessage:theo", parts, now: T0 }) as Perception
    expect((await asked()).parts).toBeUndefined()
    const { text, parts } = await asked(true)
    expect(parts!.map((p) => p.text).join("")).toBe(text)
    return parts!
  }

  it("marks what can wait, and never a limit, a norm, somebody's trust or what is due", async () => {
    const parts = await split("morning! how are you?")
    const call = await dispatchTool(friends, "perceive", { room: "imessage:theo", parts: true }, undefined, undefined, undefined, undefined, { store: living })
    expect((call.result as Perception).parts).toEqual(expect.any(Array))
    const waits = parts.filter((p) => p.waits)
    expect(waits).toEqual([
      { text: "\nAbout the room (strong: Lively after six)", waits: "about", count: 1 },
      { text: "; strong: Throws big bowls", waits: "about", count: 1 },
      { text: expect.stringMatching(/^\nWho is where now .*\n- Theo: .*At the kiln/), waits: "where", count: 1 },
    ])
    const stays = parts.filter((p) => !p.waits).map((p) => p.text).join("")
    for (const said of ["One emoji at most", "no photos here", "Write in the morning", "don't ring before ten", "Opens his show", "The glaze arrives", "Theo (family)", "owed by you"]) expect(stays).toContain(said)
  })

  it("keeps what is due tomorrow where somebody is, when that day is still further off in UTC", async () => {
    const now = new Date("2026-12-29T22:00:00.000Z")
    await observe(friends, living, { room: { id: "imessage:theo", kind: "direct" }, now, events: [{ type: "message", from: "theo", text: "morning!", at: now.toISOString() }] })
    await living.updateRhythm("theo", () => ({ friendId: "theo", timeZone: "Asia/Tokyo", timeZoneBasis: "stated", timeZoneSource: "agent", updatedAt: now.toISOString(), utcHourCounts: [], messages: 0, activeDays: 0, schemaVersion: 1 }))
    await put(THEO, { kind: "follow_up", text: "Sits his driving test", dueAt: "2026-12-31T00:00:00.000Z", strength: 0.9 })
    await put(THEO, { kind: "follow_up", text: "Flies home", dueAt: "2027-01-01T00:00:00.000Z", strength: 0.9 })
    const { parts } = await perceive(friends, living, { room: "imessage:theo", parts: true, now }) as Perception
    expect(parts!.filter((p) => p.waits).map((p) => p.text)).toEqual([expect.stringContaining("Flies home")])
  })

  it("keeps where people are when the talk is physical", async () => {
    const parts = await split("could you lock the door at home?")
    expect(parts.filter((p) => p.waits === "where")).toEqual([])
    expect(parts.map((p) => p.text).join("")).toContain("At the kiln")
  })
})
