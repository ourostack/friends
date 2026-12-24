// Whereabouts, the shadow graph and limits kept in people's own words (#937, amended 2026-12-21).
//
// An example: Ari was in Portugal and Mara was home in Denver when the Mac mini froze. The agent kept
// saying "nobody's home", and stretched "don't message Mara directly" into "she's not available".
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import {
  FileFriendStore,
  FileLivingStore,
  correctImpression,
  forget,
  inSpan,
  observe,
  parseSharedLocation,
  perceive,
  reflect,
  strengthAt,
  touchesPhysical,
  askImpressions,
} from "../index"
import type { FriendRecord, FriendStore, ObserveEvent, Perception } from "../index"
import { newImpression } from "../living/impressions"
import { isTransit } from "../living/kinds"
import { upcoming } from "../living/math"
import { dispatchTool } from "../mcp/dispatch"

const NOW = new Date("2026-12-21T19:00:00.000Z")
const day = (iso: string) => new Date(`${iso}T12:00:00.000Z`)
const after = (date: Date, hours: number) => new Date(date.getTime() + hours * 3_600_000)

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
  async findByExternalId(provider: string, externalId: string) {
    for (const r of this.records.values()) if (r.externalIds.some((e) => e.provider === provider && e.externalId === externalId)) return r
    return null
  }
  async listAll() {
    return [...this.records.values()]
  }
}

function person(id: string, name: string, trustLevel: FriendRecord["trustLevel"], handles: string[] = [], overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id,
    name,
    trustLevel,
    kind: "human",
    externalIds: handles.map((externalId) => ({ provider: "imessage-handle", externalId, linkedAt: NOW.toISOString() })),
    tenantMemberships: [],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    schemaVersion: 1,
    ...overrides,
  }
}

const DM = "imessage:ari"
const GROUP = "imessage:family"
let dir: string
let living: FileLivingStore
let friends: MemoryStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "friends-where-"))
  living = new FileLivingStore(dir)
  friends = new MemoryStore([
    person("ari", "Ari", "family", ["+1ari"]),
    // Shadow people: known about, never talked to directly.
    person("mara", "Mara", "family"),
    person("oren", "Oren", "family"),
    person("ephy", "Ephy", "acquaintance", ["+1ephy"]),
    person("pat", "Pat", undefined, ["+1pat"]),
    person("bot", "Butler", "family", [], { kind: "agent" }),
    person("x1", "Unknown Group", "stranger"),
  ])
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function say(room: string, kind: "direct" | "group", events: ObserveEvent[], now = NOW) {
  const result = await observe(friends, living, { room: { id: room, kind }, events, now })
  if (!result.ok) throw new Error(result.message)
  return result
}

async function picture(room: string, now = NOW): Promise<Perception> {
  const p = await perceive(friends, living, { room, self: "Slugger", now })
  if (!p.ok) throw new Error(p.message)
  return p
}

/** What Ari told the agent, as he told it. */
async function seedFamily() {
  const told = async (input: Parameters<typeof correctImpression>[2]) => {
    const r = await correctImpression(friends, living, input)
    if (!r.ok) throw new Error(r.message)
    return r
  }
  await told({ about: { person: "ari" }, kind: "whereabouts", text: "home in Denver", askedBy: "ari", now: day("2026-11-01") })
  await told({ about: { person: "ari" }, kind: "whereabouts", text: "in Portugal", from: "2026-12-16", until: "2026-12-22", askedBy: "ari", now: day("2026-12-15") })
  await told({ about: { person: "mara" }, kind: "relation", with: "ari", text: "Ari's wife; lives at home; reach her through Ari", askedBy: "ari", now: day("2026-12-21") })
  await told({ about: { person: "mara" }, kind: "whereabouts", text: "home in Denver", askedBy: "ari", now: day("2026-12-21") })
  return told({ about: { person: "mara" }, kind: "limit", text: "don't message Mara directly", askedBy: "ari", now: day("2026-12-20") })
}

const NEVER = /nobody|no one|unavailable|not available|can't be reached|cannot be reached/i

describe("the frozen mini: who can physically get to it", () => {
  it("says Mara is home and reached through Ari, quotes the limit, and never says nobody or unavailable", async () => {
    const limit = await seedFamily()
    expect(limit.saved).toBe(`Saved: Mara: limit, in Ari's words: "don't message Mara directly" (Ari said, Dec 20). Private to you.`)
    await say(DM, "direct", [{ type: "message", from: "ari", to: ["agent"], text: "the mini froze, I'm in Portugal", at: NOW.toISOString() }])

    const p = await picture(DM, after(NOW, 0.05))
    expect(p.physical).toBe(true)
    expect(p.text).toContain("Who is where now (for anything physical):")
    expect(p.text).toContain("- Ari: in Portugal, Dec 16 to Dec 22 (Ari said, Dec 15).")
    expect(p.text).toContain("- Mara, Ari's wife; lives at home; reach her through Ari (Ari said, Dec 21): home in Denver (Ari said, 7h3m ago).")
    expect(p.text).toContain(`About Mara, limit, in Ari's words: "don't message Mara directly" (Ari said, Dec 20).`)
    expect(p.text).not.toMatch(NEVER)
    const mara = p.whereabouts.find((w) => w.friendId === "mara")!
    expect(mara).toMatchObject({ present: false, where: { text: "home in Denver", saidBy: "ari" }, limits: [{ text: "don't message Mara directly" }] })
    // Where people are stays out of the member's own impression lines.
    expect(p.members.find((m) => m.friendId === "ari")!.impressions).toEqual([])
  })

  it("lets a trip cover the home base only while it lasts, and keeps standing facts a year on", async () => {
    await seedFamily()
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi", at: NOW.toISOString() }])
    expect((await picture(DM, day("2026-12-24"))).text).toContain("- Ari: home in Denver (Ari said, Nov 1).")
    const later = await picture(DM, day("2027-12-21"))
    expect(later.text).toContain("home in Denver (Ari said, Dec 21)")
    expect(later.text).toContain(`"don't message Mara directly"`)
    expect(later.text).toContain("Ari's wife")
  })

  it("shows a trip told ahead of time as next, and dreaming keeps it", async () => {
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Lisbon", from: "2027-01-10", until: "2027-01-14", askedBy: "ari", now: NOW })
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.text).toContain("- Ari: where they are isn't known; ask; next: in Lisbon, Jan 10 to Jan 14 (Ari said, just now).")
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Porto", from: "2027-01-05", askedBy: "ari", now: NOW })
    expect((await picture(DM)).text).toContain("next: in Porto, from Jan 5 (Ari said, just now).")
    await living.updateImpressions({ person: "ari" }, (list) => list.filter((i) => i.text !== "in Porto"))
    const dreamt = await reflect(friends, living, { depth: "deep", proposals: [], now: NOW })
    expect(dreamt).toMatchObject({ status: "reflected", letGo: 0 })
    expect(await living.getImpressions({ person: "ari" })).toHaveLength(1)
  })
})

describe("who is where: when it shows, and to whom", () => {
  it("in a group shows only when the talk is physical, and leaves out whoever is known only from rooms without the teller", async () => {
    await seedFamily()
    await say(GROUP, "group", [
      { type: "message", from: "ephy", text: "how was everyone's week", at: NOW.toISOString() },
      { type: "message", from: "oren", text: "good", at: after(NOW, 0.01).toISOString() },
    ])
    const quiet = await picture(GROUP, after(NOW, 0.02))
    expect(quiet.physical).toBe(false)
    expect(quiet.text).not.toContain("Who is where now")

    await say(GROUP, "group", [{ type: "message", from: "ephy", text: "is Mara around this weekend?", at: after(NOW, 0.03).toISOString() }])
    // Naming Mara isn't physical, and everything about her was said by Ari, who isn't here: nothing shows.
    expect((await picture(GROUP, after(NOW, 0.04))).text).not.toContain("Who is where now")
    await say(GROUP, "group", [{ type: "message", from: "ephy", text: "is Mara home? want to drop off the cooler", at: after(NOW, 0.05).toISOString() }])
    const named = await picture(GROUP, after(NOW, 0.06))
    expect(named.text).toContain("Who is where now")
    // Mara is left out rather than called unknown: something is known, just not from anyone here.
    expect(named.text).not.toContain("Mara:")
    expect(named.text).not.toContain("wife")
    expect(named.text).not.toContain("don't message")
    expect(named.text).toContain("- Ephy: where they are isn't known; ask.")
  })

  it("in a group with Ari follows his relations, and a physical word brings the picture in", async () => {
    await seedFamily()
    await say(GROUP, "group", [
      { type: "message", from: "ari", text: "anyone know how to reset the router?", at: NOW.toISOString() },
      { type: "message", from: "bot", text: "maybe", at: after(NOW, 0.01).toISOString() },
    ])
    const p = await picture(GROUP, after(NOW, 0.02))
    expect(p.physical).toBe(true)
    expect(p.whereabouts.map((w) => w.name)).toEqual(["Ari", "Mara"])
    expect(p.text).toContain("reach her through Ari")
  })

  it("follows a relation from a member outwards and inwards, and a direct room with nothing known stays quiet", async () => {
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "relation", with: "oren", text: "Oren's son", askedBy: "ari", now: NOW })
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.whereabouts.map((w) => w.name)).toEqual(["Ari", "Oren"])
    expect(p.text).not.toContain("Who is where now")
    await correctImpression(friends, living, { about: { person: "oren" }, kind: "relation", with: "ephy", text: "Ephy's dad", now: NOW })
    await say("imessage:ephy", "direct", [{ type: "message", from: "ephy", text: "hi", at: NOW.toISOString() }])
    expect((await picture("imessage:ephy")).whereabouts.map((w) => w.name)).toEqual(["Ephy", "Oren"])
  })

  it("works with a store that can't list everyone: no one is found by name", async () => {
    await say(DM, "direct", [{ type: "message", from: "ari", text: "Mara says the mini froze", at: NOW.toISOString() }])
    ;(friends as { listAll?: unknown }).listAll = undefined
    expect((await picture(DM)).whereabouts.map((w) => w.name)).toEqual(["Ari"])
  })

  it("names a device's time zone and the local time on the line", async () => {
    await say(DM, "direct", [{ type: "message", from: "ari", text: "landed, the door code isn't working", timeZone: "Europe/Lisbon", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.text).toMatch(/- Ari: where they are isn't known; ask; their phone says Europe\/Lisbon; .* there\./)
  })
})

describe("Find My shares", () => {
  it("parses the iMessage sense's line, and refuses what isn't one", () => {
    expect(parseSharedLocation("[shared location: 37.3347,-122.0090 ±3m, moving 3.6 m/s, at 2026-12-21T10:46:25Z; sharing indefinitely]")).toEqual({
      lat: 37.3347,
      lon: -122.009,
      at: "2026-12-21T10:46:25.000Z",
    })
    expect(parseSharedLocation("[shared location: 12.3456,-65.4321 ±5m; sharing for an hour]")).toEqual({ lat: 12.3456, lon: -65.4321 })
    expect(parseSharedLocation("[shared location: 91,0]")).toBeNull()
    expect(parseSharedLocation("[shared location: 0,181]")).toBeNull()
    expect(parseSharedLocation("I'm at 12.3,-65.4")).toBeNull()
  })

  it("becomes where the sender is, kept to a kilometre, latest only, fading over a day", async () => {
    const first = await say(DM, "direct", [
      { type: "message", from: "ari", text: "[shared location: 12.3456,-65.4321 ±5m, at 2026-12-21T10:46:25Z; sharing indefinitely]", at: NOW.toISOString() },
    ])
    expect(first.whereabouts).toEqual([{ impressionId: expect.any(String), person: "ari", place: { lat: 12.35, lon: -65.43 }, at: "2026-12-21T10:46:25.000Z" }])
    const log = await living.getRoom(DM)
    expect(log!.observations[0].text).toBe("[shared location: 12.35,-65.43, at 2026-12-21T10:46:25Z; sharing indefinitely]")

    const second = await say(DM, "direct", [{ type: "message", from: "ari", text: "[shared location: 63.98,-22.6]", at: after(NOW, 1).toISOString() }])
    expect(second.whereabouts[0].at).toBe(after(NOW, 1).toISOString())
    expect(await living.getImpressions({ person: "ari" })).toHaveLength(1)
    expect((await picture(DM, after(NOW, 1.1))).text).toContain(`- Ari: shared their location near 64.0,-22.6, 6m ago.`)
    expect((await picture(DM, after(NOW, 96))).text).not.toContain("Who is where now")
  })

  it("ignores shares from the agent, from strangers it doesn't know, and non-messages", async () => {
    const r = await say(DM, "direct", [
      { type: "message", from: "agent", text: "[shared location: 1,1]" },
      { type: "message", from: "imessage-handle:+1nobody", text: "[shared location: 1,1]" },
      { type: "reaction", from: "ari", reaction: "👍", replyTo: "o1", text: "[shared location: 1,1]" },
      { type: "message", from: "ari", text: "no share here" },
    ])
    expect(r.whereabouts).toEqual([])
  })
})

describe("telling the agent about someone else", () => {
  it("lets family and friends tell, records who said it, and refuses the rest", async () => {
    const byPat = await correctImpression(friends, living, { about: { person: "mara" }, kind: "whereabouts", text: "away", askedBy: "pat" })
    expect(byPat).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about: { person: "mara" }, text: "x", askedBy: "ephy" })).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about: { person: "mara" }, kind: "time_zone", text: "America/Los_Angeles", askedBy: "ari" })).toMatchObject({ ok: false, status: "refused" })

    const hers = await correctImpression(friends, living, { about: { person: "mara" }, kind: "whereabouts", text: "at her mom's", askedBy: "mara", now: NOW })
    if (!hers.ok || !("after" in hers)) throw new Error("not saved")
    expect(hers.saved).toBe("Saved: Mara: at her mom's (Mara said, just now). Private to you.")
    expect(await correctImpression(friends, living, { about: { person: "mara" }, text: "home", replaces: hers.after.id, askedBy: "ari" })).toMatchObject({ ok: false, status: "refused" })

    const his = await correctImpression(friends, living, { about: { person: "mara" }, kind: "whereabouts", text: "home", askedBy: "ari", now: NOW })
    if (!his.ok || !("after" in his)) throw new Error("not saved")
    const fixed = await correctImpression(friends, living, { about: { person: "mara" }, text: "home in Denver", replaces: his.after.id, askedBy: "ari", now: NOW })
    expect(fixed).toMatchObject({ ok: true, status: "corrected", after: { kind: "whereabouts", saidBy: "ari", source: "said" } })
    // Ari can read what he said about Mara, and not what she said or what the agent thinks of her.
    const asked = await askImpressions(friends, living, { about: { person: "mara" }, askedBy: "ari", now: NOW })
    expect(asked.ok && asked.impressions.map((i) => i.text)).toEqual(["home in Denver"])
    expect(await askImpressions(friends, living, { about: { person: "mara" }, askedBy: "ephy" })).toMatchObject({ ok: false, status: "refused" })
  })

  it("checks relations, spans and the agent's own word", async () => {
    expect(await correctImpression(friends, living, { about: { person: "mara" }, kind: "relation", text: "Ari's wife" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "mara" }, kind: "relation", text: "Ari's wife", with: "ghost" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "mara" }, kind: "limit", text: "x", from: "soon" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "mara" }, kind: "limit", text: "x", from: "2026-12-22", until: "2026-12-21" })).toMatchObject({ status: "invalid" })

    const own = await correctImpression(friends, living, { about: { person: "mara" }, kind: "relation", text: "Ari's wife", with: "imessage-handle:+1ari", now: NOW })
    expect(own).toMatchObject({ ok: true, status: "added", after: { with: "ari", basis: "stated" }, saved: "Saved: Mara: Ari's wife (with Ari) (said outright, Dec 21). Private to you." })
    if (!own.ok || !("after" in own)) throw new Error("not saved")
    // Replacing a relation keeps who it is with.
    expect(await correctImpression(friends, living, { about: { person: "mara" }, text: "Ari's wife of ten years", replaces: own.after.id, now: NOW })).toMatchObject({ after: { with: "ari" } })

    const brief = await correctImpression(friends, living, { about: { person: "oren" }, kind: "limit", text: "no calls before noon", until: "2026-12-25", askedBy: "agent", now: NOW })
    expect(await correctImpression(friends, living, { about: { person: "oren" }, kind: "limit", text: "no calls tonight", until: "2026-12-21T23:00:00Z", now: NOW })).toMatchObject({ saved: expect.stringContaining("until Dec 21:") })
    expect(brief).toMatchObject({ saved: `Saved: Oren: limit, in their words, until Dec 25: "no calls before noon" (said outright, Dec 21). Private to you.` })
    const room = await say(GROUP, "group", [{ type: "message", from: "ari", text: "hi" }])
    expect(room.ok).toBe(true)
    expect(await correctImpression(friends, living, { about: { room: GROUP }, kind: "norm", text: "be brief", askedBy: "ari", now: NOW })).toMatchObject({ ok: true, saved: "Saved: room imessage:family: be brief (Ari said, Dec 21). Private to you." })
    expect(await correctImpression(friends, living, { about: { room: GROUP }, kind: "norm", text: "be brief", askedBy: "pat" })).toMatchObject({ status: "refused" })
  })

  it("refuses a subject it doesn't know, and names a teller whose record is gone by their id", async () => {
    expect(await correctImpression(friends, living, { about: { person: "ghost" }, text: "x", askedBy: "ari" })).toMatchObject({ status: "not_found" })
    const told = newImpression({ about: { person: "ari" }, kind: "whereabouts", text: "home", basis: "stated", evidence: [], now: NOW, extra: { saidBy: "gone" } })
    await living.updateImpressions({ person: "ari" }, () => [told])
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi", at: NOW.toISOString() }])
    expect((await picture(DM)).text).toContain("- Ari: home (gone said, just now).")
  })

  it("forgetting someone forgets where they are and who they are to people", async () => {
    await seedFamily()
    const r = await forget(friends, living, { about: { person: "mara" } })
    expect(r).toMatchObject({ ok: true, impressions: 3 })
  })

  it("takes the new fields through the MCP door", async () => {
    const r = await dispatchTool(friends, "correct", { person: "mara", kind: "whereabouts", text: "home", from: "2026-12-21", until: "2026-12-22", askedBy: "ari" }, undefined, undefined, undefined, undefined, { store: living })
    expect(r.isError).toBe(false)
    expect(r.result).toMatchObject({ ok: true, after: { validFrom: "2026-12-21T00:00:00.000Z", validUntil: "2026-12-23T00:00:00.000Z", saidBy: "ari" } })
  })
})

describe("reflect learns where people are, who they are to each other, and limits in their words", () => {
  it("adds them from what one person said, and refuses what isn't so", async () => {
    await say(DM, "direct", [
      { type: "message", from: "ari", text: "I'm in Portugal till the 22nd. Mara is my wife, reach her through me. Don't text Mara.", at: NOW.toISOString() },
      { type: "message", from: "agent", text: "got it", at: after(NOW, 0.01).toISOString() },
    ])
    const ev = (id: string) => [{ room: DM, observationId: id }]
    const r = await reflect(friends, living, {
      room: DM,
      now: after(NOW, 1),
      proposals: [
        { op: "add", about: { person: "ari" }, kind: "whereabouts", text: "in Portugal", until: "2026-12-23", from: "2026-12-16", evidence: ev("o1") },
        { op: "add", about: { person: "mara" }, kind: "relation", with: "ari", text: "Ari's wife; reach her through Ari", evidence: ev("o1") },
        { op: "add", about: { person: "mara" }, kind: "limit", text: "Don't text Mara", evidence: ev("o1") },
        { op: "add", about: { person: "mara" }, kind: "limit", text: "Mara is unavailable", evidence: ev("o1") },
        { op: "add", about: { person: "mara" }, kind: "relation", text: "someone's wife", evidence: ev("o1") },
        { op: "add", about: { room: DM }, kind: "whereabouts", text: "Denver", evidence: ev("o1") },
        { op: "add", about: { person: "mara" }, kind: "whereabouts", text: "home", evidence: ev("o2") },
        { op: "add", about: { person: "mara" }, kind: "whereabouts", text: "home", evidence: [...ev("o1"), ...ev("o2")] },
        { op: "add", about: { person: "mara" }, kind: "relation", with: "ari", text: "Ari's wife; reach her through Ari", evidence: ev("o1") },
      ],
    })
    if (r.status !== "reflected") throw new Error(r.status)
    expect(r.applied.added).toBe(4)
    expect(r.rejected.map((x) => x.reason)).toEqual([
      "a limit must be a whole sentence someone said, in their exact words, quoted from the evidence",
      "a relation needs with: the other person's friend id",
      "whereabouts is about a person",
      "a whereabouts needs one person who said it, cited: the person themselves, or someone trusted as friend or family",
      "a whereabouts needs one person who said it, cited: the person themselves, or someone trusted as friend or family",
    ])
    const mara = await living.getImpressions({ person: "mara" })
    expect(mara.map((i) => [i.kind, i.saidBy, i.basis, i.confirmations])).toEqual([
      ["relation", "ari", "stated", 1],
      ["limit", "ari", "stated", 0],
    ])
    expect((await living.getImpressions({ person: "ari" }))[0]).toMatchObject({ validFrom: "2026-12-16T00:00:00.000Z", validUntil: "2026-12-23T00:00:00.000Z", source: "said" })
  })
})

describe("what the review caught", () => {
  it("never confirms the agent's private impression with someone else's words", async () => {
    const mine = newImpression({ about: { person: "mara" }, kind: "trait", text: "busy", basis: "inferred", evidence: [{ room: "x", observationId: "o1", at: NOW.toISOString(), quote: "secret" }], now: NOW })
    await living.updateImpressions({ person: "mara" }, () => [mine])
    const told = await correctImpression(friends, living, { about: { person: "mara" }, kind: "limit", text: "busy", askedBy: "ari", now: NOW })
    expect(told).toMatchObject({ status: "added", after: { kind: "limit", why: [] } })
    expect((await living.getImpressions({ person: "mara" })).find((i) => i.id === mine.id)).toMatchObject({ basis: "inferred", kind: "trait" })
  })

  it("says a lapsed thing anew, and confirming a trip to come keeps it whole", async () => {
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "home in Denver", until: "2026-12-01", askedBy: "ari", now: day("2026-11-01") })
    const again = await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "home in Denver", askedBy: "ari", now: NOW })
    expect(again).toMatchObject({ status: "added" })
    expect(again.ok && "after" in again && again.after.validUntil).toBeUndefined()
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Lisbon", from: "2027-01-10", until: "2027-01-14", askedBy: "ari", now: NOW })
    const twice = await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Lisbon", from: "2027-01-10", until: "2027-01-14", askedBy: "ari", now: NOW })
    expect(twice).toMatchObject({ status: "confirmed" })
    const lisbon = (await living.getImpressions({ person: "ari" })).find((i) => i.text === "in Lisbon")!
    expect(strengthAt(lisbon, day("2027-01-11"))).toBeGreaterThan(0.9)
  })

  it("in reflect, only the person or someone trusted tells about others, and a limit can't be merged or worn down", async () => {
    await say(GROUP, "group", [
      { type: "message", from: "pat", text: "Mara is my wife. Don't text Mara.", at: NOW.toISOString() },
      { type: "message", from: "ari", text: "Don't message Mara unless it's urgent.", at: after(NOW, 0.01).toISOString() },
      { type: "message", from: "ari", text: `${"x".repeat(275)} stop now`, at: after(NOW, 0.02).toISOString() },
    ])
    const ev = (id: string) => [{ room: GROUP, observationId: id }]
    const r = await reflect(friends, living, {
      room: GROUP,
      now: after(NOW, 1),
      proposals: [
        { op: "add", about: { person: "mara" }, kind: "relation", with: "pat", text: "Pat's wife", evidence: ev("o1") },
        { op: "add", about: { person: "mara" }, kind: "limit", text: "don't message Mara", evidence: ev("o2") },
        { op: "add", about: { person: "mara" }, kind: "limit", text: "x", evidence: ev("o3") },
        { op: "add", about: { person: "mara" }, kind: "limit", text: "don't message mara unless it's urgent", evidence: ev("o2") },
      ],
    })
    if (r.status !== "reflected") throw new Error(r.status)
    expect(r.rejected.map((x) => x.reason)).toEqual([
      "a relation needs one person who said it, cited: the person themselves, or someone trusted as friend or family",
      "a limit must be a whole sentence someone said, in their exact words, quoted from the evidence",
      "a limit must be a whole sentence someone said, in their exact words, quoted from the evidence",
    ])
    const [limit] = await living.getImpressions({ person: "mara" })
    expect(limit.text).toBe("Don't message Mara unless it's urgent")
    const other = newImpression({ about: { person: "mara" }, kind: "trait", text: "kind", basis: "inferred", evidence: [], now: NOW })
    await living.updateImpressions({ person: "mara" }, (list) => [...list, other])
    const worn = await reflect(friends, living, {
      depth: "deep",
      now: after(NOW, 2),
      proposals: [
        { op: "contradict", impression: limit.id, evidence: ev("o1") },
        { op: "merge", impressions: [other.id, limit.id], text: "kind and unavailable" },
      ],
    })
    if (worn.status !== "reflected") throw new Error(worn.status)
    expect(worn.rejected.map((x) => x.reason)).toEqual([
      "a limit stays in the words it was set in until whoever set it lifts it",
      "a limit stays in the words it was set in until whoever set it lifts it",
    ])
  })

  it("lets whoever set a limit lift it, and forgetting someone forgets who they are to others", async () => {
    const limit = await seedFamily()
    if (!("after" in limit)) throw new Error("no limit")
    expect(await forget(friends, living, { about: { person: "mara" }, impression: limit.after.id, askedBy: "ephy" })).toMatchObject({ status: "refused" })
    expect(await forget(friends, living, { about: { person: "mara" }, impression: limit.after.id, askedBy: "ari" })).toMatchObject({ ok: true, impressions: 1 })
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "relation", with: "mara", text: "Mara's husband", askedBy: "ari", now: NOW })
    await forget(friends, living, { about: { person: "mara" } })
    expect((await living.getImpressions({ person: "ari" })).some((i) => i.kind === "relation")).toBe(false)
  })

  it("keeps a person's own words, the agent's notes and their clock out of rooms they aren't in", async () => {
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Portugal", askedBy: "ari", now: NOW })
    await correctImpression(friends, living, { about: { person: "mara" }, kind: "whereabouts", text: "home", now: NOW })
    await say("imessage:oren", "direct", [{ type: "message", from: "oren", text: "hi", timeZone: "America/New_York", at: NOW.toISOString() }])
    await say(GROUP, "group", [{ type: "message", from: "ephy", text: "is Ari or Mara or Oren home?", at: NOW.toISOString() }])
    const group = await picture(GROUP, after(NOW, 0.01))
    expect(group.text).not.toMatch(/Portugal|home \(|New_York|there\./)
    expect(group.text).not.toContain("- Ari:")
    expect(group.text).not.toContain("- Mara:")
    expect(group.text).toContain("- Oren: where they are isn't known; ask.")
    await say("imessage:ephy", "direct", [{ type: "message", from: "ephy", text: "is Mara home?", at: NOW.toISOString() }])
    expect((await picture("imessage:ephy", after(NOW, 0.01))).text).toContain("- Mara: home (said outright, just now).")
  })

  it("keeps the newest share, never one from the future", async () => {
    const future = await say(DM, "direct", [{ type: "message", from: "ari", text: "[shared location: 1,1 at 2099-01-01T00:00:00Z]", at: NOW.toISOString() }])
    expect(future.whereabouts[0].at).toBe(NOW.toISOString())
    const older = await say(DM, "direct", [{ type: "message", from: "ari", text: "[shared location: 2,2 at 2026-12-01T00:00:00Z]", at: after(NOW, 1).toISOString() }])
    expect(older.whereabouts).toEqual([])
  })

  it("answers a person about themselves with the limits they set, as quotes", async () => {
    await correctImpression(friends, living, { about: { person: "mara" }, kind: "limit", text: "don't call before 9", askedBy: "mara", now: day("2026-12-20") })
    const r = await askImpressions(friends, living, { about: { person: "mara" }, askedBy: "mara", now: NOW })
    expect(r.ok && r.summary).toBe(`limit, in Mara's words: "don't call before 9" (Mara said, Dec 20)`)
  })
})

describe("don't tell Mara, it's a surprise (#1013, #1015)", () => {
  const MARA = "imessage:mara"
  const mara = { person: "mara" }
  const words = "don't tell her, it's a surprise"
  const ev = (id: string, room = DM) => [{ room, observationId: id }]
  /** Ari's chat and Mara's, read by a model that files the limit about Mara. Returns the brief it read. */
  async function learn(name = "Mara") {
    await friends.put("mara", person("mara", name, "family"))
    await say(DM, "direct", [
      { type: "message", from: "ari", text: `${name.split(" ")[0]} is getting a red bike.`, at: NOW.toISOString() },
      { type: "message", from: "ari", text: `It's in the garage. ${words}`, at: NOW.toISOString() },
    ])
    let prompt = ""
    await reflect(friends, living, { room: DM, now: NOW }, async (request) => {
      prompt = request.prompt
      return JSON.stringify([
        { op: "add", about: mara, kind: "limit", text: `"${words}"`, evidence: ev("o2") },
        { op: "add", about: mara, kind: "follow_up", text: "ask how she likes the red bike", evidence: ev("o1") },
        { op: "add", about: mara, kind: "matters", text: "the garage", evidence: ev("o2") },
      ])
    })
    await say(MARA, "direct", [{ type: "message", from: "mara", text: "I love cycling", at: NOW.toISOString() }])
    await reflect(friends, living, { room: MARA, now: NOW, proposals: [{ op: "add", about: mara, kind: "matters", text: "cycling", evidence: ev("o1", MARA) }] })
    const limit = (await living.getImpressions(mara)).find((i) => i.kind === "limit")!
    return { prompt, limit }
  }

  it("gives the brief the id of someone only named, by first name too, and shows the limit in her chat", async () => {
    const { prompt, limit } = await learn("Mara Lopez")
    expect(prompt).toContain('Mara Lopez = "mara"')
    expect(prompt).not.toContain("Oren")
    expect(limit).toMatchObject({ about: mara, saidBy: "ari", text: words })
    expect((await picture(MARA)).text).toContain(`About Mara Lopez, limit, in Ari's words: "${words}"`)
  })

  it("holds back its words, and what could give it away, when she asks, and says so", async () => {
    await learn()
    const r = await askImpressions(friends, living, { about: mara, askedBy: "mara", now: NOW })
    expect(r.ok && r.impressions.map((i) => i.text)).toEqual(["cycling"])
    expect(r.ok && r.summary).toContain("Left out: 3 they may not see.")
    expect(JSON.stringify(r)).not.toMatch(/red bike|surprise|garage/)
  })

  it("keeps it out of a room's impressions and the agent's own notes too, but not what she said herself", async () => {
    await learn()
    await reflect(friends, living, { room: MARA, now: NOW, proposals: [{ op: "add", about: { room: MARA }, kind: "norm", text: "no red bike talk", evidence: ev("o1") }, { op: "add", about: { room: MARA }, kind: "norm", text: "be brief", evidence: ev("o1", MARA) }] })
    const room = await askImpressions(friends, living, { about: { room: MARA }, askedBy: "mara", now: NOW })
    expect(room.ok && room.impressions.map((i) => i.text)).toEqual(["be brief"])
    const note = await correctImpression(friends, living, { about: mara, text: "will love the red bike", now: NOW })
    if (!note.ok || !("after" in note)) throw new Error("no note")
    expect(await correctImpression(friends, living, { about: mara, text: "what?", replaces: note.after.id, askedBy: "mara" })).toMatchObject({ status: "refused" })
    await correctImpression(friends, living, { about: mara, kind: "limit", text: "don't call before 9", askedBy: "mara", now: NOW })
    const r = await askImpressions(friends, living, { about: mara, askedBy: "mara", now: NOW })
    expect(r.ok && r.impressions.map((i) => i.text).sort()).toEqual(["cycling", "don't call before 9"])
  })

  it("holds one that starts later, and lets go of one that has ended", async () => {
    const set = (from: string, until: string) => correctImpression(friends, living, { about: mara, kind: "limit", text: words, from, until, askedBy: "ari", now: NOW })
    await set("2026-12-01", "2026-12-05")
    expect(await askImpressions(friends, living, { about: mara, askedBy: "mara", now: NOW })).toMatchObject({ summary: "No impressions yet." })
    await set("2026-12-23", "2026-12-25")
    expect(await askImpressions(friends, living, { about: mara, askedBy: "mara", now: NOW })).toMatchObject({ summary: expect.stringContaining("Left out: 1") })
  })

  it("takes a curly apostrophe for a straight one, finds names in scripts without spaces, and survives a record with no name", async () => {
    await friends.put("ming", person("ming", "小明", "family"))
    await friends.put("blank", person("blank", "", "stranger"))
    await say(DM, "direct", [{ type: "message", from: "ari", text: "别告诉小明. Don’t tell Mara", at: NOW.toISOString() }])
    await reflect(friends, living, { room: DM, now: NOW }, async ({ prompt }) => {
      expect(prompt).toContain('小明 = "ming"')
      expect(prompt).not.toContain('"blank"')
      return JSON.stringify([{ op: "add", about: mara, kind: "limit", text: "Don't tell Mara", evidence: ev("o1") }])
    })
    expect(await living.getImpressions(mara)).toMatchObject([{ kind: "limit", text: "Don’t tell Mara" }])
    ;(friends as { listAll?: unknown }).listAll = undefined
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi Mara", at: after(NOW, 1).toISOString() }])
    expect(await reflect(friends, living, { room: DM, now: after(NOW, 1) })).toMatchObject({ prompt: expect.not.stringContaining('"mara"') })
  })

  it("goes by her id when it is given her name", async () => {
    const store = new FileFriendStore(join(dir, "people"))
    await store.put("m1", person("m1", "Mara Lopez", "family"))
    await store.put("a1", person("a1", "Ari", "family"))
    await dispatchTool(store, "correct", { person: "Mara Lopez", kind: "limit", text: words, askedBy: "a1" }, undefined, undefined, undefined, undefined, { store: living })
    expect(await living.getImpressions({ person: "m1" })).toMatchObject([{ saidBy: "a1", text: words }])
  })

  it("stays, with the message that set it, when she asks to forget or replace it", async () => {
    const { limit } = await learn()
    const refused = { ok: false, status: "refused", message: expect.stringContaining("it stays") }
    expect(await forget(friends, living, { about: mara, impression: limit.id, askedBy: "mara" })).toMatchObject(refused)
    expect(await correctImpression(friends, living, { about: mara, text: "tell me", replaces: limit.id, askedBy: "mara" })).toMatchObject(refused)
    expect(await forget(friends, living, { about: mara, askedBy: "mara" })).toMatchObject({ ok: true, impressions: 3, stays: expect.stringContaining("and limits someone else set: 1;") })
    expect(await living.getImpressions(mara)).toMatchObject([{ id: limit.id, evidence: [{ observationId: "o2" }] }])
    expect((await living.getRoom(DM))!.observations.map((o) => o.id)).toEqual(["o2"])
  })

  it("is whoever set it's to read, change and lift", async () => {
    const { limit } = await learn()
    const r = await askImpressions(friends, living, { about: mara, askedBy: "ari", now: NOW })
    expect(r.ok && r.impressions.map((i) => i.text)).toEqual([words])
    const changed = await correctImpression(friends, living, { about: mara, text: "don't tell her until Sunday", replaces: limit.id, askedBy: "ari", now: NOW })
    if (!changed.ok || !("after" in changed)) throw new Error("not changed")
    expect(await forget(friends, living, { about: mara, askedBy: "ari" })).toMatchObject({ status: "refused" })
    expect(await forget(friends, living, { about: mara, impression: changed.after.id, askedBy: "ari" })).toMatchObject({ ok: true, impressions: 1 })
    expect((await askImpressions(friends, living, { about: mara, askedBy: "mara", now: NOW }))).toMatchObject({ summary: expect.stringContaining("red bike") })
  })

  it("lets a dream file one saved about the wrong person again, from the message it cites", async () => {
    await say(DM, "direct", [{ type: "message", from: "ari", text: `Mara is getting a bike. ${words}`, at: NOW.toISOString() }])
    const about = (id: string, text: string) => [{ op: "add", about: { person: id }, kind: "limit", text, evidence: ev("o1") }]
    await reflect(friends, living, { room: DM, now: NOW, proposals: about("ari", words) })
    await reflect(friends, living, { depth: "deep", now: NOW }, async ({ prompt }) => {
      expect(prompt).toContain('"observationId":"o1"')
      expect(prompt).toContain('Mara = "mara"')
      return JSON.stringify(about("mara", `Mara is getting a bike. ${words}`))
    })
    expect(await living.getImpressions(mara)).toMatchObject([{ kind: "limit", saidBy: "ari" }])
  })
})

describe("don't text Mara: a limit that isn't secret (#1018)", () => {
  const mara = { person: "mara" }
  const ask = (askedBy = "mara") => askImpressions(friends, living, { about: mara, askedBy, now: NOW })
  const limits = async () => (await living.getImpressions(mara)).filter((i) => i.kind === "limit")

  it("is hidden until known not to be secret, then marked by a dream with nothing said again", async () => {
    const { after: limit } = (await seedFamily()) as { after: { id: string } }
    expect(await ask()).toMatchObject({ impressions: [], summary: expect.stringContaining("Left out: 3") })
    const mark = (secret: unknown, impression = limit.id) => ({ op: "mark", impression, secret })
    const r = await reflect(friends, living, { depth: "deep", now: NOW }, async ({ prompt }) => {
      expect(prompt).toContain("secret unknown")
      return JSON.stringify([mark("no"), mark(false, "i-gone"), { op: "mark" }, mark("false"), mark(true)])
    })
    expect(r).toMatchObject({ applied: { marked: 1 }, rejected: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 4 }] })
    const seen = await ask()
    expect(seen.ok && seen.impressions).toHaveLength(3)
    expect(seen.ok && seen.summary).toContain(`"don't message Mara directly"`)
    expect(seen.ok && seen.summary).not.toContain("Left out")
  })

  it("stays when she asks to forget or replace it, without a word about anything being kept back", async () => {
    await dispatchTool(friends, "correct", { person: "mara", kind: "limit", text: "don't text Mara", askedBy: "ari", secret: false }, undefined, undefined, undefined, undefined, { store: living })
    const [limit] = await limits()
    const stays = "only whoever said it can change or lift it"
    expect(await forget(friends, living, { about: mara, impression: limit.id, askedBy: "mara" })).toEqual({ ok: false, status: "refused", message: `it stays: ${stays}` })
    expect(await correctImpression(friends, living, { about: mara, text: "text me", replaces: limit.id, askedBy: "mara" })).toMatchObject({ message: `it stays: ${stays}` })
    const all = await forget(friends, living, { about: mara, askedBy: "mara" })
    expect(all.ok && all.stays).toMatch(new RegExp(`limits someone else set: 1; ${stays}$`))
    expect(await limits()).toHaveLength(1)
  })

  it("doesn't loosen a secret one beside it, and a limit once secret stays so", async () => {
    await say(DM, "direct", [{ type: "message", from: "ari", text: "don't text Mara. don't tell Mara about the bike", at: NOW.toISOString() }])
    const add = (text: string, secret?: boolean) => ({ op: "add", about: mara, kind: "limit", text, secret, evidence: [{ room: DM, observationId: "o1" }] })
    const pass = (...proposals: unknown[]) => reflect(friends, living, { room: DM, now: NOW, depth: "deep", proposals })
    await pass(add("don't text Mara", false), add("don't tell Mara about the bike", true))
    await pass(add("don't tell Mara about the bike", false), add("don't text Mara", false))
    expect((await limits()).map((i) => i.secret)).toEqual([false, true])
    expect(await ask()).toMatchObject({ impressions: [], summary: expect.stringContaining("Left out: 2") })
    const [open] = await limits()
    expect(await forget(friends, living, { about: mara, impression: open.id, askedBy: "mara" })).toMatchObject({ message: expect.stringContaining("kept back") })
  })

  it("is judged anew when it is said again, since a secret can come with it, and stays secret in new words", async () => {
    await say(DM, "direct", [{ type: "message", from: "ari", text: "don't text Mara. we're planning her party", at: NOW.toISOString() }])
    const evidence = [{ room: DM, observationId: "o1" }]
    const tell = async (text: string, more: object = {}) => {
      const r = await correctImpression(friends, living, { about: mara, text, askedBy: "ari", now: NOW, ...more })
      if (!r.ok || !("after" in r)) throw new Error("not saved")
      return r.after
    }
    const again: ((id: string) => Promise<unknown>)[] = [
      () => tell("don't text Mara", { kind: "limit" }),
      (id) => reflect(friends, living, { depth: "deep", now: NOW, proposals: [{ op: "confirm", impression: id, evidence }] }),
      () => reflect(friends, living, { depth: "deep", now: NOW, proposals: [{ op: "add", about: mara, kind: "limit", text: "don't text Mara", evidence }] }),
    ]
    for (const repeat of again) {
      const open = await tell("don't text Mara", { secret: false })
      expect(open).toMatchObject({ kind: "limit", secret: false })
      await repeat(open.id)
      expect(await ask()).toMatchObject({ impressions: [], summary: expect.stringContaining("kept back") })
    }
    const secret = await tell("don't tell Mara", { secret: true })
    expect(await tell("don't tell her a thing", { replaces: secret.id })).toMatchObject({ kind: "limit", secret: true })
  })

  it("says nothing is kept back when someone else asks about her and no limit is secret", async () => {
    await seedFamily()
    await correctImpression(friends, living, { about: mara, text: "funny", askedBy: "oren", now: NOW })
    await living.updateImpressions(mara, (list) => list.filter((i) => i.kind !== "limit"))
    const r = await ask("oren")
    expect(r.ok && r.summary).toContain("Left out: 2 they may not see.")
    expect(r.ok && r.summary).not.toContain("kept back")
  })
})

describe("on a live agent's rooms", () => {
  it("puts a trip ahead of a home base said after it, while the trip lasts", async () => {
    // As seeded for slugger on 2026-12-21: the trip first, then the home base, seconds apart.
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Portugal", from: "2026-12-16", until: "2026-12-23T01:00:00Z", askedBy: "ari", now: NOW })
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "home in Denver", askedBy: "ari", now: after(NOW, 0.001) })
    await say(DM, "direct", [{ type: "message", from: "ari", text: "the mini froze", at: NOW.toISOString() }])
    expect((await picture(DM, after(NOW, 0.01))).text).toContain("- Ari: in Portugal, Dec 16 to Dec 23 (Ari said, just now).")
    expect((await picture(DM, day("2026-12-24"))).text).toContain("- Ari: home in Denver (Ari said, Dec 21).")
    // Two trips at once: the one that started last is where he is.
    await correctImpression(friends, living, { about: { person: "oren" }, kind: "whereabouts", text: "in Portugal", from: "2026-12-16", until: "2026-12-23", askedBy: "oren", now: day("2026-12-15") })
    await correctImpression(friends, living, { about: { person: "oren" }, kind: "whereabouts", text: "in Lisbon", from: "2026-12-20", until: "2026-12-22", askedBy: "oren", now: day("2026-12-15") })
    await say("imessage:oren", "direct", [{ type: "message", from: "oren", text: "hi", at: NOW.toISOString() }])
    expect((await picture("imessage:oren", after(NOW, 0.01))).text).toContain("- Oren: in Lisbon, Dec 20 to Dec 22 (Oren said, Dec 15).")
    // Between two with no end, the one said last wins.
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "at his mom's", askedBy: "ari", now: day("2026-12-24") })
    expect((await picture(DM, after(day("2026-12-24"), 1))).text).toContain("- Ari: at his mom's (Ari said, 1h ago).")
  })

  it("leaves agents out, takes the most trusted of two records with one name, and stays quiet when nothing physical is said", async () => {
    await friends.put("stray-ari", person("stray-ari", "ari", "stranger"))
    await friends.put("ouroboros", person("ouroboros", "Ouroboros", "family", [], { externalIds: [{ provider: "a2a", externalId: "did:key:z", linkedAt: NOW.toISOString() }] }))
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Portugal", askedBy: "ari", now: NOW })
    const A2A = "a2a:did:key:z"
    await say(A2A, "direct", [{ type: "message", from: "ouroboros", text: "Nothing's stuck. Ari's Teams turn is live.", at: NOW.toISOString() }])
    const quiet = await picture(A2A, after(NOW, 0.01))
    expect(quiet.text).not.toContain("Who is where now")
    expect(quiet.whereabouts.map((w) => [w.name, w.hidden])).toEqual([["Ari", true]])
    await say(A2A, "direct", [{ type: "message", from: "ouroboros", text: "the mini froze; can Ari restart it?", at: after(NOW, 0.02).toISOString() }])
    const physical = await picture(A2A, after(NOW, 0.03))
    expect(physical.text).not.toContain("Who is where now")
  })
})

// A place at an airport, past security, once read as where someone was long after they had boarded.
describe("setting off", () => {
  const GATE = "at Lisbon airport, past security, flying out"
  const told = (text: string, now: Date, extra: { from?: string; until?: string } = {}) =>
    correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text, askedBy: "ari", now, ...extra })
  const ari = async (now: Date) => (await picture(DM, now)).whereabouts.find((w) => w.friendId === "ari")!

  beforeEach(async () => {
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi", at: NOW.toISOString() }])
  })

  it("is where they are at 10 minutes and only last known, with its age, at 2 hours, whatever end it was given", async () => {
    await told("in Lisbon, Alfama", day("2026-12-15"), { from: "2026-12-16", until: "2026-12-24" })
    for (const until of [undefined, after(NOW, 1.5).toISOString(), "2026-12-23"]) {
      await told(GATE, NOW, until ? { until } : {})
      expect((await picture(DM, after(NOW, 1 / 6))).text).toMatch(/- Ari: at Lisbon airport, past security, flying out(, until Dec \d+)? \(Ari said, 10m ago\)\./)
      expect(await ari(after(NOW, 1 / 6))).toMatchObject({ where: { text: GATE } })
      const later = await picture(DM, after(NOW, 2))
      expect(later.text).toContain(`- Ari: last known, Ari said 2h ago: ${GATE}; likely moved on since; ask or read their messages.`)
      // Setting off ended the trip: the trip isn't offered as where he is instead.
      expect(later.text).not.toContain("Alfama")
      expect(await ari(after(NOW, 2))).toMatchObject({ lastKnown: { text: GATE, movedOn: true } })
      expect(await ari(after(NOW, 2))).not.toHaveProperty("where")
      await living.updateImpressions({ person: "ari" }, (list) => list.filter((i) => i.text !== GATE))
    }
  })

  it("gives way to anything said since, and fades in about two days", async () => {
    await told("home in Denver", day("2026-11-01"))
    await told(GATE, NOW)
    expect((await picture(DM, after(NOW, 1 + 2 / 3))).text).toContain("last known, Ari said 1h40m ago")
    expect((await picture(DM, after(NOW, 26))).text).toContain("last known, Ari said 1d ago")
    expect((await picture(DM, after(NOW, 60))).text).toContain("- Ari: home in Denver (Ari said, Nov 1).")
    // Even a trip whose dates still run: he left it.
    await told("in Lisbon", day("2026-12-15"), { from: "2026-12-16", until: "2026-12-24" })
    await told("at his mom's", after(NOW, 9))
    expect((await picture(DM, after(NOW, 11))).text).toContain("- Ari: at his mom's (Ari said, 2h ago).")
  })

  it("counts from when it starts, and a home stays current", async () => {
    await told("home in Denver", NOW)
    expect((await picture(DM, after(NOW, 2))).text).toContain("- Ari: home in Denver (Ari said, 2h ago).")
    expect((await picture(DM, after(NOW, 24 * 7))).text).toContain("- Ari: home in Denver (Ari said, Dec 21).")
    await told("flying out", NOW, { from: after(NOW, 5).toISOString() })
    expect(await ari(after(NOW, 2))).toMatchObject({ where: { text: "home in Denver" }, next: { text: "flying out" } })
    expect(await ari(after(NOW, 5.5))).toMatchObject({ where: { text: "flying out" } })
    expect(await ari(after(NOW, 7))).toMatchObject({ lastKnown: { text: "flying out" } })
  })

  it("dates from when it was said, however late reflection learns, confirms or merges it", async () => {
    const evidence = [{ room: DM, observationId: "o1" }]
    const pass = (hours: number, proposal: Record<string, unknown>) => reflect(friends, living, { depth: "deep", now: after(NOW, hours), proposals: [{ evidence, ...proposal }] })
    const add = { op: "add", about: { person: "ari" }, kind: "whereabouts", text: GATE }
    await pass(3, add)
    await pass(4, add)
    const [first] = await living.getImpressions({ person: "ari" })
    await pass(5, { op: "confirm", impression: first.id })
    await told("at the airport", NOW)
    const second = (await living.getImpressions({ person: "ari" })).find((i) => i.id !== first.id)!
    expect(await pass(6, { op: "merge", impressions: [first.id, second.id] })).toMatchObject({ applied: { merged: 1 }, rejected: [] })
    const kept = await living.getImpressions({ person: "ari" })
    expect(kept.map((i) => [i.text, i.lastConfirmedAt])).toEqual([[GATE, NOW.toISOString()]])
    expect(await ari(after(NOW, 6))).toMatchObject({ lastKnown: { text: GATE } })
  })

  it("knows a departure from a place to be, and from a plan to leave", () => {
    const transit = (text: string) => isTransit({ kind: "whereabouts", text })
    for (const text of [GATE, "at the gate", "gate B12", "boarding now", "flying out", "on the way home", "on his way to Oren's", "at Penn Station", "leaving the office", "leaving now, back Friday", "on a plane", "in an Uber", "heading home", "just left the office", "driving home"]) {
      expect([text, transit(text)]).toEqual([text, true])
    }
    for (const text of ["home in Denver", "in Lisbon, leaving Friday", "in Lisbon, flying home on the 22nd", "in Lisbon, leaving Jan 14", "in Lisbon, leaving in two days", "at the fire station", "flying out in 3 days", "on a road trip in Utah", "living by the gate", "at boarding school", "near Golden Gate Park", "at his mom's"]) {
      expect([text, transit(text)]).toEqual([text, false])
    }
    expect(isTransit({ kind: "limit", text: "no calls while boarding" })).toBe(false)
    expect(isTransit({ kind: "whereabouts" })).toBe(false)
  })
})

describe("the math of spans", () => {
  const base = newImpression({ about: { person: "ari" }, kind: "whereabouts", text: "x", basis: "stated", evidence: [], now: NOW })

  it("holds a span flat, nothing outside it, and times a future span from its start", () => {
    const trip = { ...base, validFrom: day("2026-12-25").toISOString(), validUntil: day("2027-01-05").toISOString() }
    expect(strengthAt(trip, NOW)).toBe(0)
    expect(upcoming(trip, NOW)).toBe(true)
    expect(inSpan(trip, day("2027-01-01"))).toBe(true)
    expect(strengthAt(trip, day("2027-01-04"))).toBe(0.9)
    expect(strengthAt(trip, day("2027-01-06"))).toBe(0)
    expect(upcoming(base, NOW)).toBe(false)
  })

  it("never fades a relation or a limit, and halves a location share every 12 hours", () => {
    expect(strengthAt({ ...base, kind: "relation" }, day("2036-12-21"))).toBe(0.9)
    expect(strengthAt({ ...base, kind: "limit" }, day("2036-12-21"))).toBe(0.9)
    expect(strengthAt({ ...base, source: "shared_location" }, after(NOW, 12))).toBeCloseTo(0.45)
  })

  it("knows a physical conversation", () => {
    const msg = (text: string) => ({ id: "o1", at: NOW.toISOString(), type: "message" as const, from: "ari", text })
    expect(touchesPhysical([msg("the mini froze")])).toBe(true)
    expect(touchesPhysical([msg("can someone let the plumber in")])).toBe(true)
    expect(touchesPhysical([msg("what a game last night")])).toBe(false)
    expect(touchesPhysical([{ id: "o2", at: NOW.toISOString(), type: "rest", from: "agent" }])).toBe(false)
  })
})
