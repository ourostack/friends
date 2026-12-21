// Whereabouts, the shadow graph and limits kept in people's own words (#937, amended 2026-12-21).
//
// The case this exists for: Ari was in Iceland and Rachel was home in Seattle when the Mac mini froze. The agent kept
// saying "nobody's home", and stretched "don't message Rachel directly" into "she's not available".
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import {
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
    person("rachel", "Rachel", "family"),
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
  await told({ about: { person: "ari" }, kind: "whereabouts", text: "home in Seattle", askedBy: "ari", now: day("2026-11-01") })
  await told({ about: { person: "ari" }, kind: "whereabouts", text: "in Iceland", from: "2026-12-16", until: "2026-12-22", askedBy: "ari", now: day("2026-12-15") })
  await told({ about: { person: "rachel" }, kind: "relation", with: "ari", text: "Ari's wife; lives at home; reach her through Ari", askedBy: "ari", now: day("2026-12-21") })
  await told({ about: { person: "rachel" }, kind: "whereabouts", text: "home in Seattle", askedBy: "ari", now: day("2026-12-21") })
  return told({ about: { person: "rachel" }, kind: "limit", text: "don't message Rachel directly", askedBy: "ari", now: day("2026-12-20") })
}

const NEVER = /nobody|no one|unavailable|not available|can't be reached|cannot be reached/i

describe("the frozen mini: who can physically get to it", () => {
  it("says Rachel is home and reached through Ari, quotes the limit, and never says nobody or unavailable", async () => {
    const limit = await seedFamily()
    expect(limit.saved).toBe(`Saved: Rachel: limit, in Ari's words: "don't message Rachel directly" (Ari said, Dec 20). Private to you.`)
    await say(DM, "direct", [{ type: "message", from: "ari", to: ["agent"], text: "the mini froze, I'm in Iceland", at: NOW.toISOString() }])

    const p = await picture(DM, after(NOW, 0.05))
    expect(p.physical).toBe(true)
    expect(p.text).toContain("Who is where now (for anything physical):")
    expect(p.text).toContain("- Ari: in Iceland, Dec 16 to Dec 22 (Ari said, Dec 15).")
    expect(p.text).toContain("- Rachel, Ari's wife; lives at home; reach her through Ari (Ari said, Dec 21): home in Seattle (Ari said, Dec 21).")
    expect(p.text).toContain(`About Rachel, limit, in Ari's words: "don't message Rachel directly" (Ari said, Dec 20).`)
    expect(p.text).not.toMatch(NEVER)
    const rachel = p.whereabouts.find((w) => w.friendId === "rachel")!
    expect(rachel).toMatchObject({ present: false, where: { text: "home in Seattle", saidBy: "ari" }, limits: [{ text: "don't message Rachel directly" }] })
    // Where people are stays out of the member's own impression lines.
    expect(p.members.find((m) => m.friendId === "ari")!.impressions).toEqual([])
  })

  it("lets a trip cover the home base only while it lasts, and keeps standing facts a year on", async () => {
    await seedFamily()
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi", at: NOW.toISOString() }])
    expect((await picture(DM, day("2026-12-24"))).text).toContain("- Ari: home in Seattle (Ari said, Nov 1).")
    const later = await picture(DM, day("2027-12-21"))
    expect(later.text).toContain("home in Seattle (Ari said, Dec 21)")
    expect(later.text).toContain(`"don't message Rachel directly"`)
    expect(later.text).toContain("Ari's wife")
  })

  it("shows a trip told ahead of time as next, and dreaming keeps it", async () => {
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Lisbon", from: "2027-01-10", until: "2027-01-14", askedBy: "ari", now: NOW })
    await say(DM, "direct", [{ type: "message", from: "ari", text: "hi", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.text).toContain("- Ari: where they are isn't known; ask; next: in Lisbon, Jan 10 to Jan 14 (Ari said, Dec 21).")
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Porto", from: "2027-01-05", askedBy: "ari", now: NOW })
    expect((await picture(DM)).text).toContain("next: in Porto, from Jan 5 (Ari said, Dec 21).")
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

    await say(GROUP, "group", [{ type: "message", from: "ephy", text: "is Rachel around this weekend?", at: after(NOW, 0.03).toISOString() }])
    // Naming Rachel isn't physical, and everything about her was said by Ari, who isn't here: nothing shows.
    expect((await picture(GROUP, after(NOW, 0.04))).text).not.toContain("Who is where now")
    await say(GROUP, "group", [{ type: "message", from: "ephy", text: "is Rachel home? want to drop off the cooler", at: after(NOW, 0.05).toISOString() }])
    const named = await picture(GROUP, after(NOW, 0.06))
    expect(named.text).toContain("Who is where now")
    // Rachel is left out rather than called unknown: something is known, just not from anyone here.
    expect(named.text).not.toContain("Rachel:")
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
    expect(p.whereabouts.map((w) => w.name)).toEqual(["Ari", "Rachel"])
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
    await say(DM, "direct", [{ type: "message", from: "ari", text: "Rachel says the mini froze", at: NOW.toISOString() }])
    ;(friends as { listAll?: unknown }).listAll = undefined
    expect((await picture(DM)).whereabouts.map((w) => w.name)).toEqual(["Ari"])
  })

  it("names a device's time zone and the local time on the line", async () => {
    await say(DM, "direct", [{ type: "message", from: "ari", text: "landed, the door code isn't working", timeZone: "Atlantic/Reykjavik", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.text).toMatch(/- Ari: where they are isn't known; ask; their phone says Atlantic\/Reykjavik; .* there\./)
  })
})

describe("Find My shares", () => {
  it("parses the iMessage sense's line, and refuses what isn't one", () => {
    expect(parseSharedLocation("[shared location: 37.3347,-122.0090 ±3m, moving 3.6 m/s, at 2026-12-21T10:46:25Z; sharing indefinitely]")).toEqual({
      lat: 37.3347,
      lon: -122.009,
      at: "2026-12-21T10:46:25.000Z",
    })
    expect(parseSharedLocation("[shared location: 64.1466,-21.9426 ±5m; sharing for an hour]")).toEqual({ lat: 64.1466, lon: -21.9426 })
    expect(parseSharedLocation("[shared location: 91,0]")).toBeNull()
    expect(parseSharedLocation("[shared location: 0,181]")).toBeNull()
    expect(parseSharedLocation("I'm at 64.1,-21.9")).toBeNull()
  })

  it("becomes where the sender is, kept to a kilometre, latest only, fading over a day", async () => {
    const first = await say(DM, "direct", [
      { type: "message", from: "ari", text: "[shared location: 64.1466,-21.9426 ±5m, at 2026-12-21T10:46:25Z; sharing indefinitely]", at: NOW.toISOString() },
    ])
    expect(first.whereabouts).toEqual([{ impressionId: expect.any(String), person: "ari", place: { lat: 64.15, lon: -21.94 }, at: "2026-12-21T10:46:25.000Z" }])
    const log = await living.getRoom(DM)
    expect(log!.observations[0].text).toBe("[shared location: 64.15,-21.94, at 2026-12-21T10:46:25Z; sharing indefinitely]")

    const second = await say(DM, "direct", [{ type: "message", from: "ari", text: "[shared location: 63.98,-22.6]", at: after(NOW, 1).toISOString() }])
    expect(second.whereabouts[0].at).toBe(after(NOW, 1).toISOString())
    expect(await living.getImpressions({ person: "ari" })).toHaveLength(1)
    expect((await picture(DM, after(NOW, 1.1))).text).toContain(`- Ari: shared their location near 64.0,-22.6, Dec 21 20:00Z.`)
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
    const byPat = await correctImpression(friends, living, { about: { person: "rachel" }, kind: "whereabouts", text: "away", askedBy: "pat" })
    expect(byPat).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, text: "x", askedBy: "ephy" })).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, kind: "time_zone", text: "America/Los_Angeles", askedBy: "ari" })).toMatchObject({ ok: false, status: "refused" })

    const hers = await correctImpression(friends, living, { about: { person: "rachel" }, kind: "whereabouts", text: "at her mom's", askedBy: "rachel", now: NOW })
    if (!hers.ok || !("after" in hers)) throw new Error("not saved")
    expect(hers.saved).toBe("Saved: Rachel: at her mom's (Rachel said, Dec 21). Private to you.")
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, text: "home", replaces: hers.after.id, askedBy: "ari" })).toMatchObject({ ok: false, status: "refused" })

    const his = await correctImpression(friends, living, { about: { person: "rachel" }, kind: "whereabouts", text: "home", askedBy: "ari", now: NOW })
    if (!his.ok || !("after" in his)) throw new Error("not saved")
    const fixed = await correctImpression(friends, living, { about: { person: "rachel" }, text: "home in Seattle", replaces: his.after.id, askedBy: "ari", now: NOW })
    expect(fixed).toMatchObject({ ok: true, status: "corrected", after: { kind: "whereabouts", saidBy: "ari", source: "said" } })
    // Ari still can't read what the agent thinks of Rachel.
    expect(await askImpressions(friends, living, { about: { person: "rachel" }, askedBy: "ari" })).toMatchObject({ ok: false, status: "refused" })
  })

  it("checks relations, spans and the agent's own word", async () => {
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, kind: "relation", text: "Ari's wife" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, kind: "relation", text: "Ari's wife", with: "ghost" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, kind: "limit", text: "x", from: "soon" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, kind: "limit", text: "x", from: "2026-12-22", until: "2026-12-21" })).toMatchObject({ status: "invalid" })

    const own = await correctImpression(friends, living, { about: { person: "rachel" }, kind: "relation", text: "Ari's wife", with: "imessage-handle:+1ari", now: NOW })
    expect(own).toMatchObject({ ok: true, status: "added", after: { with: "ari", basis: "stated" }, saved: "Saved: Rachel: Ari's wife (with Ari) (said outright, Dec 21). Private to you." })
    if (!own.ok || !("after" in own)) throw new Error("not saved")
    // Replacing a relation keeps who it is with.
    expect(await correctImpression(friends, living, { about: { person: "rachel" }, text: "Ari's wife of ten years", replaces: own.after.id, now: NOW })).toMatchObject({ after: { with: "ari" } })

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
    expect((await picture(DM)).text).toContain("- Ari: home (gone said, Dec 21).")
  })

  it("forgetting someone forgets where they are and who they are to people", async () => {
    await seedFamily()
    const r = await forget(friends, living, { about: { person: "rachel" } })
    expect(r).toMatchObject({ ok: true, impressions: 3 })
  })

  it("takes the new fields through the MCP door", async () => {
    const r = await dispatchTool(friends, "correct", { person: "rachel", kind: "whereabouts", text: "home", from: "2026-12-21", until: "2026-12-22", askedBy: "ari" }, undefined, undefined, undefined, undefined, { store: living })
    expect(r.isError).toBe(false)
    expect(r.result).toMatchObject({ ok: true, after: { validFrom: "2026-12-21T00:00:00.000Z", validUntil: "2026-12-23T00:00:00.000Z", saidBy: "ari" } })
  })
})

describe("reflect learns where people are, who they are to each other, and limits in their words", () => {
  it("adds them from what one person said, and refuses what isn't so", async () => {
    await say(DM, "direct", [
      { type: "message", from: "ari", text: "I'm in Iceland till the 22nd. Rachel is my wife, reach her through me. Don't text Rachel.", at: NOW.toISOString() },
      { type: "message", from: "agent", text: "got it", at: after(NOW, 0.01).toISOString() },
    ])
    const ev = (id: string) => [{ room: DM, observationId: id }]
    const r = await reflect(friends, living, {
      room: DM,
      now: after(NOW, 1),
      proposals: [
        { op: "add", about: { person: "ari" }, kind: "whereabouts", text: "in Iceland", until: "2026-12-23", from: "2026-12-16", evidence: ev("o1") },
        { op: "add", about: { person: "rachel" }, kind: "relation", with: "ari", text: "Ari's wife; reach her through Ari", evidence: ev("o1") },
        { op: "add", about: { person: "rachel" }, kind: "limit", text: "Don't text Rachel", evidence: ev("o1") },
        { op: "add", about: { person: "rachel" }, kind: "limit", text: "Rachel is unavailable", evidence: ev("o1") },
        { op: "add", about: { person: "rachel" }, kind: "relation", text: "someone's wife", evidence: ev("o1") },
        { op: "add", about: { room: DM }, kind: "whereabouts", text: "Seattle", evidence: ev("o1") },
        { op: "add", about: { person: "rachel" }, kind: "whereabouts", text: "home", evidence: ev("o2") },
        { op: "add", about: { person: "rachel" }, kind: "whereabouts", text: "home", evidence: [...ev("o1"), ...ev("o2")] },
        { op: "add", about: { person: "rachel" }, kind: "relation", with: "ari", text: "Ari's wife; reach her through Ari", evidence: ev("o1") },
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
    const rachel = await living.getImpressions({ person: "rachel" })
    expect(rachel.map((i) => [i.kind, i.saidBy, i.basis, i.confirmations])).toEqual([
      ["relation", "ari", "stated", 1],
      ["limit", "ari", "stated", 0],
    ])
    expect((await living.getImpressions({ person: "ari" }))[0]).toMatchObject({ validFrom: "2026-12-16T00:00:00.000Z", validUntil: "2026-12-23T00:00:00.000Z", source: "said" })
  })
})

describe("what the review caught", () => {
  it("never confirms the agent's private impression with someone else's words", async () => {
    const mine = newImpression({ about: { person: "rachel" }, kind: "trait", text: "busy", basis: "inferred", evidence: [{ room: "x", observationId: "o1", at: NOW.toISOString(), quote: "secret" }], now: NOW })
    await living.updateImpressions({ person: "rachel" }, () => [mine])
    const told = await correctImpression(friends, living, { about: { person: "rachel" }, kind: "limit", text: "busy", askedBy: "ari", now: NOW })
    expect(told).toMatchObject({ status: "added", after: { kind: "limit", why: [] } })
    expect((await living.getImpressions({ person: "rachel" })).find((i) => i.id === mine.id)).toMatchObject({ basis: "inferred", kind: "trait" })
  })

  it("says a lapsed thing anew, and confirming a trip to come keeps it whole", async () => {
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "home in Seattle", until: "2026-12-01", askedBy: "ari", now: day("2026-11-01") })
    const again = await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "home in Seattle", askedBy: "ari", now: NOW })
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
      { type: "message", from: "pat", text: "Rachel is my wife. Don't text Rachel.", at: NOW.toISOString() },
      { type: "message", from: "ari", text: "Don't message Rachel unless it's urgent.", at: after(NOW, 0.01).toISOString() },
      { type: "message", from: "ari", text: `${"x".repeat(275)} stop now`, at: after(NOW, 0.02).toISOString() },
    ])
    const ev = (id: string) => [{ room: GROUP, observationId: id }]
    const r = await reflect(friends, living, {
      room: GROUP,
      now: after(NOW, 1),
      proposals: [
        { op: "add", about: { person: "rachel" }, kind: "relation", with: "pat", text: "Pat's wife", evidence: ev("o1") },
        { op: "add", about: { person: "rachel" }, kind: "limit", text: "don't message Rachel", evidence: ev("o2") },
        { op: "add", about: { person: "rachel" }, kind: "limit", text: "x", evidence: ev("o3") },
        { op: "add", about: { person: "rachel" }, kind: "limit", text: "don't message rachel unless it's urgent", evidence: ev("o2") },
      ],
    })
    if (r.status !== "reflected") throw new Error(r.status)
    expect(r.rejected.map((x) => x.reason)).toEqual([
      "a relation needs one person who said it, cited: the person themselves, or someone trusted as friend or family",
      "a limit must be a whole sentence someone said, in their exact words, quoted from the evidence",
      "a limit must be a whole sentence someone said, in their exact words, quoted from the evidence",
    ])
    const [limit] = await living.getImpressions({ person: "rachel" })
    expect(limit.text).toBe("Don't message Rachel unless it's urgent")
    const other = newImpression({ about: { person: "rachel" }, kind: "trait", text: "kind", basis: "inferred", evidence: [], now: NOW })
    await living.updateImpressions({ person: "rachel" }, (list) => [...list, other])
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
    expect(await forget(friends, living, { about: { person: "rachel" }, impression: limit.after.id, askedBy: "ephy" })).toMatchObject({ status: "refused" })
    expect(await forget(friends, living, { about: { person: "rachel" }, impression: limit.after.id, askedBy: "ari" })).toMatchObject({ ok: true, impressions: 1 })
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "relation", with: "rachel", text: "Rachel's husband", askedBy: "ari", now: NOW })
    await forget(friends, living, { about: { person: "rachel" } })
    expect((await living.getImpressions({ person: "ari" })).some((i) => i.kind === "relation")).toBe(false)
  })

  it("keeps a person's own words, the agent's notes and their clock out of rooms they aren't in", async () => {
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Iceland", askedBy: "ari", now: NOW })
    await correctImpression(friends, living, { about: { person: "rachel" }, kind: "whereabouts", text: "home", now: NOW })
    await say("imessage:oren", "direct", [{ type: "message", from: "oren", text: "hi", timeZone: "America/New_York", at: NOW.toISOString() }])
    await say(GROUP, "group", [{ type: "message", from: "ephy", text: "is Ari or Rachel or Oren home?", at: NOW.toISOString() }])
    const group = await picture(GROUP, after(NOW, 0.01))
    expect(group.text).not.toMatch(/Iceland|home \(|New_York|there\./)
    expect(group.text).not.toContain("- Ari:")
    expect(group.text).not.toContain("- Rachel:")
    expect(group.text).toContain("- Oren: where they are isn't known; ask.")
    await say("imessage:ephy", "direct", [{ type: "message", from: "ephy", text: "is Rachel home?", at: NOW.toISOString() }])
    expect((await picture("imessage:ephy", after(NOW, 0.01))).text).toContain("- Rachel: home (said outright, Dec 21).")
  })

  it("keeps the newest share, never one from the future", async () => {
    const future = await say(DM, "direct", [{ type: "message", from: "ari", text: "[shared location: 1,1 at 2099-01-01T00:00:00Z]", at: NOW.toISOString() }])
    expect(future.whereabouts[0].at).toBe(NOW.toISOString())
    const older = await say(DM, "direct", [{ type: "message", from: "ari", text: "[shared location: 2,2 at 2026-12-01T00:00:00Z]", at: after(NOW, 1).toISOString() }])
    expect(older.whereabouts).toEqual([])
  })

  it("answers a person about themselves with who said what, limits as quotes", async () => {
    await seedFamily()
    const r = await askImpressions(friends, living, { about: { person: "rachel" }, askedBy: "rachel", now: NOW })
    expect(r.ok && r.summary).toContain(`limit, in Ari's words: "don't message Rachel directly" (Ari said, Dec 20)`)
  })
})

describe("on a live agent's rooms", () => {
  it("puts a trip ahead of a home base said after it, while the trip lasts", async () => {
    // As seeded for slugger on 2026-12-21: the trip first, then the home base, seconds apart.
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Iceland", from: "2026-12-16", until: "2026-12-23T01:00:00Z", askedBy: "ari", now: NOW })
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "home in Seattle", askedBy: "ari", now: after(NOW, 0.001) })
    await say(DM, "direct", [{ type: "message", from: "ari", text: "the mini froze", at: NOW.toISOString() }])
    expect((await picture(DM, after(NOW, 0.01))).text).toContain("- Ari: in Iceland, Dec 16 to Dec 23 (Ari said, Dec 21).")
    expect((await picture(DM, day("2026-12-24"))).text).toContain("- Ari: home in Seattle (Ari said, Dec 21).")
    // Two trips at once: the one that started last is where he is.
    await correctImpression(friends, living, { about: { person: "oren" }, kind: "whereabouts", text: "in Iceland", from: "2026-12-16", until: "2026-12-23", askedBy: "oren", now: day("2026-12-15") })
    await correctImpression(friends, living, { about: { person: "oren" }, kind: "whereabouts", text: "in Reykjavik", from: "2026-12-20", until: "2026-12-22", askedBy: "oren", now: day("2026-12-15") })
    await say("imessage:oren", "direct", [{ type: "message", from: "oren", text: "hi", at: NOW.toISOString() }])
    expect((await picture("imessage:oren", after(NOW, 0.01))).text).toContain("- Oren: in Reykjavik, Dec 20 to Dec 22 (Oren said, Dec 15).")
    // Between two with no end, the one said last wins.
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "at his mom's", askedBy: "ari", now: day("2026-12-24") })
    expect((await picture(DM, after(day("2026-12-24"), 1))).text).toContain("- Ari: at his mom's (Ari said, Dec 24).")
  })

  it("leaves agents out, takes the most trusted of two records with one name, and stays quiet when nothing physical is said", async () => {
    await friends.put("stray-ari", person("stray-ari", "ari", "stranger"))
    await friends.put("ouroboros", person("ouroboros", "Ouroboros", "family", [], { externalIds: [{ provider: "a2a", externalId: "did:key:z", linkedAt: NOW.toISOString() }] }))
    await correctImpression(friends, living, { about: { person: "ari" }, kind: "whereabouts", text: "in Iceland", askedBy: "ari", now: NOW })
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
