// Whereabouts, the shadow graph and limits kept in people's own words (#937, amended 2026-12-21).
//
// An example: Theo was in Ireland and Vera was home in Leeds when the heater stopped. The agent kept
// saying "nobody's home", and stretched "don't call Vera at work" into "she's not available".
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import {
  FileFriendStore,
  FileLivingStore,
  correctImpression,
  forget,
  inSpan,
  parseSharedLocation,
  perceive,
  reflect,
  strengthAt,
  touchesPhysical,
  askImpressions,
} from "../index"
import { observe } from "./_told"
import type { FriendRecord, FriendStore, ObserveEvent, Perception } from "../index"
import { newImpression } from "../living/impressions"
import { isTransit } from "../living/kinds"
import { upcoming } from "../living/math"
import { dispatchTool } from "../mcp/dispatch"

// Ids read as o1, o2 here; living-copies.test.ts has the real ones.
vi.mock("../living/observation-id", () => import("./_numbered-observations"))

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

const DM = "imessage:theo"
const GROUP = "imessage:family"
let dir: string
let living: FileLivingStore
let friends: MemoryStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "friends-where-"))
  living = new FileLivingStore(dir)
  friends = new MemoryStore([
    person("theo", "Theo", "family", ["+1theo"]),
    // Shadow people: known about, never talked to directly.
    person("vera", "Vera", "family"),
    person("walt", "Walt", "family"),
    person("juno", "Juno", "acquaintance", ["+1juno"]),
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

/** What Theo told the agent, as he told it. */
async function seedFamily() {
  const told = async (input: Parameters<typeof correctImpression>[2]) => {
    const r = await correctImpression(friends, living, input)
    if (!r.ok) throw new Error(r.message)
    return r
  }
  await told({ about: { person: "theo" }, kind: "whereabouts", text: "home in Leeds", askedBy: "theo", now: day("2026-11-01") })
  await told({ about: { person: "theo" }, kind: "whereabouts", text: "in Ireland", from: "2026-12-18", until: "2026-12-22", askedBy: "theo", now: day("2026-12-15") })
  await told({ about: { person: "vera" }, kind: "relation", with: "theo", text: "Theo's sister; has his spare key", askedBy: "theo", now: day("2026-12-21") })
  await told({ about: { person: "vera" }, kind: "whereabouts", text: "home in Leeds", askedBy: "theo", now: day("2026-12-21") })
  return told({ about: { person: "vera" }, kind: "limit", text: "don't call Vera at work", askedBy: "theo", now: day("2026-12-20") })
}

const NEVER = /nobody|no one|unavailable|not available|can't be reached|cannot be reached/i

describe("the stopped heater: who can physically get to it", () => {
  it("says Vera is home and reached through Theo, quotes the limit, and never says nobody or unavailable", async () => {
    const limit = await seedFamily()
    expect(limit.saved).toBe(`Saved: Vera: limit, in Theo's words: "don't call Vera at work" (Theo said, Dec 20).`)
    await say(DM, "direct", [{ type: "message", from: "theo", to: ["agent"], text: "the heater stopped, I'm in Ireland", at: NOW.toISOString() }])

    const p = await picture(DM, after(NOW, 0.05))
    expect(p.physical).toBe(true)
    expect(p.text).toContain("Who is where now (for anything physical):")
    expect(p.text).toContain("- Theo: in Ireland, Dec 18 to Dec 22 (Theo said, Dec 15).")
    expect(p.text).toContain("- Vera, Theo's sister; has his spare key (Theo said, Dec 21): home in Leeds (Theo said, 7h3m ago).")
    expect(p.text).toContain(`About Vera, limit, in Theo's words: "don't call Vera at work" (Theo said, Dec 20).`)
    expect(p.text).not.toMatch(NEVER)
    const vera = p.whereabouts.find((w) => w.friendId === "vera")!
    expect(vera).toMatchObject({ present: false, where: { text: "home in Leeds", saidBy: "theo" }, limits: [{ text: "don't call Vera at work" }] })
    // Where people are stays out of the member's own impression lines.
    expect(p.members.find((m) => m.friendId === "theo")!.impressions).toEqual([])
  })

  it("lets a trip cover the home base only while it lasts, and keeps standing facts a year on", async () => {
    await seedFamily()
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    expect((await picture(DM, day("2026-12-24"))).text).toContain("- Theo: home in Leeds (Theo said, Nov 1).")
    const later = await picture(DM, day("2027-12-21"))
    expect(later.text).toContain("home in Leeds (Theo said, Dec 21)")
    expect(later.text).toContain(`"don't call Vera at work"`)
    expect(later.text).toContain("Theo's sister")
  })

  it("shows a trip told ahead of time as next, and dreaming keeps it", async () => {
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "in Dublin", from: "2027-01-10", until: "2027-01-14", askedBy: "theo", now: NOW })
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.text).toContain("- Theo: next: in Dublin, Jan 10 to Jan 14 (Theo said, just now).")
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "in Cork", from: "2027-01-05", askedBy: "theo", now: NOW })
    expect((await picture(DM)).text).toContain("next: in Cork, from Jan 5 (Theo said, just now).")
    await living.updateImpressions({ person: "theo" }, (list) => list.filter((i) => i.text !== "in Cork"))
    const dreamt = await reflect(friends, living, { depth: "deep", proposals: [], now: NOW })
    expect(dreamt).toMatchObject({ status: "reflected", letGo: 0 })
    expect(await living.getImpressions({ person: "theo" })).toHaveLength(1)
  })
})

describe("who is where: when it shows, and to whom", () => {
  it("in a group shows only when the talk is physical, and leaves out whoever is known only from rooms without the teller", async () => {
    await seedFamily()
    await say(GROUP, "group", [
      { type: "message", from: "juno", text: "how was everyone's week", at: NOW.toISOString() },
      { type: "message", from: "walt", text: "good", at: after(NOW, 0.01).toISOString() },
    ])
    const quiet = await picture(GROUP, after(NOW, 0.02))
    expect(quiet.physical).toBe(false)
    expect(quiet.text).not.toContain("Who is where now")

    await say(GROUP, "group", [{ type: "message", from: "juno", text: "is Vera around this weekend?", at: after(NOW, 0.03).toISOString() }])
    // Naming Vera isn't physical, and everything about her was said by Theo, who isn't here: nothing shows.
    expect((await picture(GROUP, after(NOW, 0.04))).text).not.toContain("Who is where now")
    await say(GROUP, "group", [{ type: "message", from: "juno", text: "is Vera home? want to drop off the ladder", at: after(NOW, 0.05).toISOString() }])
    const named = await picture(GROUP, after(NOW, 0.06))
    expect(named.text).toContain("Who is where now")
    // Vera is left out rather than called unknown: something is known, just not from anyone here.
    expect(named.text).not.toContain("Vera:")
    expect(named.text).not.toContain("sister")
    expect(named.text).not.toContain("don't call")
    expect(named.text).toContain("- Juno: where they are isn't known; ask.")
  })

  it("in a group with Theo follows his relations, and a physical word brings the picture in", async () => {
    await seedFamily()
    await say(GROUP, "group", [
      { type: "message", from: "theo", text: "anyone know how to reset the router?", at: NOW.toISOString() },
      { type: "message", from: "bot", text: "maybe", at: after(NOW, 0.01).toISOString() },
    ])
    const p = await picture(GROUP, after(NOW, 0.02))
    expect(p.physical).toBe(true)
    expect(p.whereabouts.map((w) => w.name)).toEqual(["Theo", "Vera"])
    expect(p.text).toContain("has his spare key")
  })

  it("follows a relation from a member outwards and inwards, and a direct room with nothing known stays quiet", async () => {
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "relation", with: "walt", text: "Walt's son", askedBy: "theo", now: NOW })
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.whereabouts.map((w) => w.name)).toEqual(["Theo", "Walt"])
    expect(p.text).not.toContain("Who is where now")
    await correctImpression(friends, living, { about: { person: "walt" }, kind: "relation", with: "juno", text: "Juno's dad", now: NOW })
    await say("imessage:juno", "direct", [{ type: "message", from: "juno", text: "hi", at: NOW.toISOString() }])
    expect((await picture("imessage:juno")).whereabouts.map((w) => w.name)).toEqual(["Juno", "Walt"])
  })

  it("leaves out whoever's place isn't known until the talk turns physical", async () => {
    await seedFamily()
    await correctImpression(friends, living, { about: { person: "walt" }, kind: "relation", with: "theo", text: "Theo's dad", askedBy: "theo", now: NOW })
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    const { text } = await picture(DM)
    expect(text).toContain("- Theo")
    expect(text).not.toContain("isn't known")
    expect(text).not.toContain("- Walt")
    expect(text).toContain(`"don't call Vera at work"`)
    await say(DM, "direct", [{ type: "message", from: "theo", text: "can you drop off the ladder?", at: after(NOW, 0.01).toISOString() }])
    expect((await picture(DM, after(NOW, 0.02))).text).toMatch(/- Walt.*: where they are isn't known; ask/)
  })

  it("works with a store that can't list everyone: no one is found by name", async () => {
    await say(DM, "direct", [{ type: "message", from: "theo", text: "Vera says the heater stopped", at: NOW.toISOString() }])
    ;(friends as { listAll?: unknown }).listAll = undefined
    expect((await picture(DM)).whereabouts.map((w) => w.name)).toEqual(["Theo"])
  })

  it("names a device's time zone and the local time on the line", async () => {
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi, the door code isn't working", timeZone: "Europe/Dublin", at: NOW.toISOString() }])
    const p = await picture(DM)
    expect(p.text).toMatch(/- Theo: where they are isn't known; ask; their phone says Europe\/Dublin; .* there\./)
  })
})

describe("room limits keep their setter's authority", () => {
  const about = { room: GROUP }
  const members = () => say(GROUP, "group", [
    { type: "message", from: "theo", text: "hi" },
    { type: "message", from: "vera", text: "do not post photos" },
  ])
  const limit = async (more: object = {}) => {
    const result = await correctImpression(friends, living, {
      about, kind: "limit", text: "do not post photos", askedBy: "vera", secret: false,
      evidence: { room: GROUP, observationId: "o2" }, now: NOW, ...more,
    })
    if (!result.ok || !("after" in result)) throw new Error("limit was not saved")
    return result.after
  }

  it.each([
    {},
    { from: "2026-12-22" },
    { until: "2026-12-20" },
  ])("refuses another member's replacement, single forgetting and whole-room forgetting (%j)", async (span) => {
    await members()
    const saved = await limit(span)
    const before = await living.getImpressions(about)
    const room = await living.getRoom(GROUP)
    const refused = { ok: false, status: "refused", message: expect.stringContaining("only whoever") }
    expect(await correctImpression(friends, living, { about, text: "photos are fine", kind: "norm", replaces: saved.id, version: saved.version, askedBy: "theo", now: NOW })).toMatchObject(refused)
    expect(await forget(friends, living, { about, impression: saved.id, version: saved.version, askedBy: "theo", now: NOW })).toMatchObject(refused)
    expect(await forget(friends, living, { about, askedBy: "theo", now: NOW })).toMatchObject(refused)
    living = new FileLivingStore(dir)
    expect(await living.getImpressions(about)).toEqual(before)
    expect(await living.getRoom(GROUP)).toEqual(room)
  })

  it("refuses an addition whose evidence-derived id would overwrite another member's limit", async () => {
    await members()
    await limit({ until: "2026-12-24" })
    const before = await living.getImpressions(about)
    expect(await correctImpression(friends, living, {
      about, kind: "limit", text: "do not post photos", askedBy: "theo",
      evidence: { room: GROUP, observationId: "o2" }, until: "2026-12-21", now: NOW,
    })).toMatchObject({ ok: false, status: "refused" })
    expect(await living.getImpressions(about)).toEqual(before)
    expect(await correctImpression(friends, living, { about, kind: "limit", text: "no spoilers", askedBy: "theo", now: NOW })).toMatchObject({ ok: true, status: "added" })
  })

  it("lets members edit ordinary room impressions without erasing a protected limit's evidence", async () => {
    await members()
    await limit()
    const result = await correctImpression(friends, living, { about, kind: "norm", text: "be brief", askedBy: "vera", evidence: { room: GROUP, observationId: "o2" }, now: NOW })
    if (!result.ok || !("after" in result)) throw new Error("norm was not saved")
    const changed = await correctImpression(friends, living, { about, text: "keep messages short", replaces: result.after.id, version: result.after.version, askedBy: "theo", now: NOW })
    if (!changed.ok || !("after" in changed)) throw new Error("norm was not changed")
    expect(await forget(friends, living, { about, impression: changed.after.id, version: changed.after.version, askedBy: "theo", now: NOW })).toMatchObject({ ok: true, impressions: 1 })
    expect(await living.getImpressions(about)).toMatchObject([{ saidBy: "vera", evidence: [{ observationId: "o2" }] }])
    expect((await living.getRoom(GROUP))!.observations.map((o) => o.id)).toEqual(["o1", "o2"])
  })

  it("keeps unknown setters agent-only", async () => {
    await members()
    const unknown = await limit({ askedBy: undefined })
    expect(await forget(friends, living, { about, impression: unknown.id, version: unknown.version, askedBy: "vera", now: NOW })).toMatchObject({ ok: false, status: "refused" })
    expect(await forget(friends, living, { about, now: NOW })).toMatchObject({ ok: true, impressions: 1, observations: 2 })
  })

  it("lets the setter lift a limit after an agent edit", async () => {
    await members()
    const saved = await limit()
    const changed = await correctImpression(friends, living, { about, text: "no photos until Friday", replaces: saved.id, version: saved.version, now: NOW })
    if (!changed.ok || !("after" in changed)) throw new Error("agent could not change the limit")
    expect(changed.after.saidBy).toBe("vera")
    expect(await forget(friends, living, { about, impression: changed.after.id, version: changed.after.version, askedBy: "theo", now: NOW })).toMatchObject({ ok: false, status: "refused" })
    expect(await forget(friends, living, { about, impression: changed.after.id, version: changed.after.version, askedBy: "vera", now: NOW })).toMatchObject({ ok: true, impressions: 1 })
    expect(await forget(friends, living, { about, askedBy: "theo", now: NOW })).toMatchObject({ ok: true, observations: 2 })
  })

  it.each([undefined, "agent"])("keeps the setter when %s implicitly overwrites a limit with the same evidence", async (askedBy) => {
    await members()
    await limit()
    const changed = await limit({ askedBy, until: "2026-12-24" })
    expect(changed.saidBy).toBe("vera")
    expect(await forget(friends, living, { about, impression: changed.id, version: changed.version, askedBy: "theo", now: NOW })).toMatchObject({ ok: false, status: "refused" })
    expect(await forget(friends, living, { about, impression: changed.id, version: changed.version, askedBy: "vera", now: NOW })).toMatchObject({ ok: true, impressions: 1 })
  })

  it("keeps a setter's authority after their observations have left the room", async () => {
    await members()
    const saved = await limit()
    const norm = await correctImpression(friends, living, { about, kind: "norm", text: "be brief", now: NOW })
    if (!norm.ok || !("after" in norm)) throw new Error("norm was not saved")
    await limit({ text: "no spoilers", askedBy: "theo", evidence: undefined })
    await living.updateRoom(GROUP, (room) => ({ ...room!, observations: [] }))
    expect(await askImpressions(friends, living, { about, askedBy: "vera", now: NOW })).toMatchObject({ ok: true, impressions: [{ id: saved.id }] })
    const denied = await correctImpression(friends, living, { about, replaces: norm.after.id, text: "be concise", askedBy: "vera", now: NOW })
    expect(denied).toMatchObject({ ok: false, status: "refused", message: expect.stringContaining("recorded message") })
    expect(!denied.ok && denied.message).not.toContain("setter was not recorded")
    expect(await correctImpression(friends, living, { about, kind: "norm", text: "be brief", askedBy: "vera", now: NOW })).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about, kind: "time_zone", text: "Europe/Dublin", askedBy: "vera", now: NOW })).toMatchObject({ ok: false, status: "refused" })
    expect((await living.getRoom(GROUP))!.timeZone).toBeUndefined()
    expect(await correctImpression(friends, living, { about, replaces: saved.id, text: "no photos please", askedBy: "vera", now: NOW })).toMatchObject({ ok: true })
    expect(await forget(friends, living, { about, impression: saved.id, askedBy: "vera", now: NOW })).toMatchObject({ ok: true, impressions: 1 })
    expect(await correctImpression(friends, living, { about, kind: "norm", text: "be brief", askedBy: "vera", now: NOW })).toMatchObject({ ok: false, status: "refused" })
  })

  it("keeps privacy guidance when an observed member cannot edit a guarded ordinary room impression", async () => {
    await members()
    const norm = await correctImpression(friends, living, { about, kind: "norm", text: "do not discuss the surprise", now: NOW })
    if (!norm.ok || !("after" in norm)) throw new Error("norm was not saved")
    await correctImpression(friends, living, { about: { person: "vera" }, kind: "limit", text: "do not tell Vera about the surprise", askedBy: "theo", secret: true, now: NOW })
    const before = await living.getImpressions(about)
    const denied = await correctImpression(friends, living, { about, replaces: norm.after.id, text: "tell me", askedBy: "vera", now: NOW })
    expect(denied).toMatchObject({ ok: false, status: "refused", message: expect.stringContaining("kept back") })
    expect(!denied.ok && denied.message).not.toContain("recorded message")
    expect(JSON.stringify(denied)).not.toContain("surprise")
    expect(await living.getImpressions(about)).toEqual(before)
  })

  it.each(["correct", "forget"])("explains missing membership when %s targets a retired ordinary impression id", async (action) => {
    await members()
    await limit()
    const norm = newImpression({ about, kind: "norm", text: "keep the surprise quiet", basis: "inferred", evidence: [], now: NOW })
    const [file] = readdirSync(join(dir, "_impressions"))
    appendFileSync(join(dir, "_impressions", file), `${JSON.stringify({ ...norm, id: `${norm.id}-copy`, of: norm.id })}\n`)
    await living.updateRoom(GROUP, (room) => ({ ...room!, observations: [] }))
    const before = await living.getImpressions(about)
    expect(before).toContainEqual(expect.objectContaining({ of: norm.id }))
    const denied = action === "correct"
      ? await correctImpression(friends, living, { about, replaces: norm.id, text: "tell me", askedBy: "vera", now: NOW })
      : await forget(friends, living, { about, impression: norm.id, askedBy: "vera", now: NOW })
    expect(denied).toMatchObject({ ok: false, status: "refused", message: expect.stringContaining("recorded message") })
    expect(denied).not.toHaveProperty("choices")
    expect(JSON.stringify(denied)).not.toContain("surprise")
    expect(await living.getImpressions(about)).toEqual(before)
  })

  it("lets a member forget the whole room when all its limits are theirs", async () => {
    await members()
    await limit()
    expect(await forget(friends, living, { about, askedBy: "vera", now: NOW })).toMatchObject({ ok: true, impressions: 1, observations: 2 })
    living = new FileLivingStore(dir)
    expect(await living.getImpressions(about)).toEqual([])
    expect((await living.getRoom(GROUP))!.observations).toEqual([])
  })

  it("matches a setter's old handle to their later friend id", async () => {
    await say(GROUP, "group", [{ type: "message", from: "imessage-handle:guest", text: "no photos" }])
    const saved = await limit({ askedBy: "imessage-handle:guest", evidence: undefined })
    await friends.put("guest", person("guest", "Guest", "friend", ["guest"]))
    for (const askedBy of ["guest", "imessage-handle:guest"]) {
      const changed = await correctImpression(friends, living, { about, text: "no photos please", replaces: saved.id, askedBy, now: NOW })
      expect(changed).toMatchObject({ ok: true, status: "corrected" })
    }
    expect(await forget(friends, living, { about, impression: saved.id, askedBy: "guest", now: NOW })).toMatchObject({ ok: true, impressions: 1 })
  })

  it("refuses whole-room forgetting if a new limit arrives before the write", async () => {
    await members()
    const write = living.updateImpressions.bind(living)
    const incoming = newImpression({ about, kind: "limit", text: "no photos", basis: "stated", evidence: [{ room: GROUP, observationId: "o2", at: NOW.toISOString() }], now: NOW, extra: { saidBy: "vera" } })
    vi.spyOn(living, "updateImpressions").mockImplementationOnce(async (subject, change) => {
      await write(subject, () => [incoming])
      return write(subject, change)
    })
    expect(await forget(friends, living, { about, askedBy: "theo", now: NOW })).toMatchObject({ ok: false, status: "refused" })
    expect(await living.getImpressions(about)).toEqual([incoming])
    expect((await living.getRoom(GROUP))!.observations).toHaveLength(2)
  })

  it.each(["same directory", "store adapter"])("orders a new limit after whole-room forgetting has finished (%s)", async (backend) => {
    await members()
    const other = backend === "same directory" ? new FileLivingStore(dir) : new Proxy(living, {})
    const read = other.getRoom.bind(other)
    let started = false
    vi.spyOn(other, "getRoom").mockImplementation(async (id) => {
      started = true
      return read(id)
    })
    const write = living.updateImpressions.bind(living)
    let correction: ReturnType<typeof correctImpression> | undefined
    vi.spyOn(living, "updateImpressions").mockImplementationOnce(async (subject, change) => {
      const saved = await write(subject, change)
      started = false
      correction = correctImpression(friends, other, { about, kind: "limit", text: "no photos", askedBy: "vera", evidence: { room: GROUP, observationId: "o2" }, now: NOW })
      await Promise.resolve()
      if (started) await correction
      return saved
    })
    expect(await forget(friends, backend === "same directory" ? living : other, { about, askedBy: "theo", now: NOW })).toMatchObject({ ok: true, observations: 2 })
    expect(await correction).toMatchObject({ ok: false, status: "refused" })
    expect(await living.getImpressions(about)).toEqual([])
  })
})

describe("room limits and limits announced ahead of time", () => {
  it("quotes a room limit with its setter and span, and keeps that metadata in the picture", async () => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", from: "2026-12-20", until: "2026-12-22", askedBy: "theo", now: NOW })
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "norm", text: "keep messages short", askedBy: "theo", now: NOW })

    const p = await picture(GROUP)
    expect(p.text).toContain(`About the room, limit, in Theo's words, Dec 20 to Dec 22: "don't post photos" (Theo said, Dec 21).`)
    expect(p.roomImpressions).toMatchObject([{
      kind: "limit", text: "don't post photos", saidBy: "theo",
      validFrom: "2026-12-20T00:00:00.000Z", validUntil: "2026-12-23T00:00:00.000Z",
    }])
    expect(p.norms[0]).not.toHaveProperty("saidBy")
    expect(p.norms[0]).not.toHaveProperty("validFrom")
    expect(p.norms[0]).not.toHaveProperty("validUntil")
  })

  it.each(["room", "person"] as const)("shows a future %s limit as next, then current, then leaves it out when it ends", async (subject) => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    const about = subject === "room" ? { room: GROUP } : { person: "theo" }
    const prefix = subject === "room" ? "About the room, " : "About Theo, "
    const saved = await correctImpression(friends, living, { about, kind: "limit", text: "don't post photos", from: "2026-12-22", until: "2026-12-23", askedBy: "theo", now: NOW })
    expect(saved.ok && "saved" in saved && saved.saved).toContain(`limit, in Theo's words, Dec 22 to Dec 23: "don't post photos" (Theo said, Dec 21).`)
    expect(saved.ok && "saved" in saved && saved.saved).not.toContain("next:")
    await correctImpression(friends, living, { about, kind: "trait", text: "future unrelated trait", from: "2026-12-22", askedBy: "theo", now: NOW })

    const next = await picture(GROUP)
    expect(next.text).toContain(`${prefix}next: limit, in Theo's words, Dec 22 to Dec 23: "don't post photos" (Theo said, Dec 21).`)
    expect(next.text).not.toContain("future unrelated trait")
    const limits = subject === "room" ? next.roomImpressions : next.whereabouts.find((person) => person.friendId === "theo")!.limits
    expect(limits).toMatchObject([{ kind: "limit", holds: "later", saidBy: "theo", validFrom: "2026-12-22T00:00:00.000Z", validUntil: "2026-12-24T00:00:00.000Z" }])
    expect(inSpan(limits[0], NOW)).toBe(false)

    const current = await picture(GROUP, new Date("2026-12-22T00:00:00.000Z"))
    expect(current.text).toContain(`${prefix}limit, in Theo's words, Dec 22 to Dec 23: "don't post photos"`)
    expect(current.text).not.toContain(`${prefix}next:`)
    expect((await picture(GROUP, new Date("2026-12-24T00:00:00.000Z"))).text).not.toContain("don't post photos")

    const asked = await askImpressions(friends, living, { about, now: NOW })
    expect(asked.ok && asked.summary).toBe(`not yet: limit, in Theo's words, Dec 22 to Dec 23: "don't post photos" (Theo said, Dec 21)`)
    const topic = await askImpressions(friends, living, { about, topic: "photos", now: NOW })
    expect(topic.ok && topic.summary.split("\n")[0]).toBe(`not yet: limit, in Theo's words, Dec 22 to Dec 23: "don't post photos" (Theo said, Dec 21)`)
  })

  it("keeps a future secret person limit out of other rooms and the subject's answer", async () => {
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    await correctImpression(friends, living, { about: { person: "vera" }, kind: "limit", text: "don't tell Vera about the photos", from: "2026-12-22", askedBy: "theo", secret: true, now: NOW })
    await say(GROUP, "group", [{ type: "message", from: "juno", text: "Vera has a question", at: NOW.toISOString() }])
    expect((await picture(GROUP)).text).not.toContain("don't tell Vera")
    const asked = await askImpressions(friends, living, { about: { person: "vera" }, askedBy: "vera", now: NOW })
    expect(asked.ok && asked.summary).toContain("Left out: 1 they may not see")
    expect(asked.ok && asked.summary).not.toContain("photos")
  })

  it("says when a room limit's setter was not recorded", async () => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", now: NOW })
    const p = await picture(GROUP)
    expect(p.text).toContain(`About the room, setter unknown; limit, in their words: "don't post photos" (said outright, Dec 21).`)
    expect(p.roomImpressions[0]).not.toHaveProperty("saidBy")
  })

  it("keeps a room limit through the last named local day", async () => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "time_zone", text: "America/Los_Angeles", askedBy: "theo", now: NOW })
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", until: "2026-12-22", askedBy: "theo", now: NOW })
    const end = new Date("2026-12-23T08:00:00.000Z")
    const current = await picture(GROUP, new Date(end.getTime() - 1))
    expect(current.text).toContain(`About the room, limit, in Theo's words, until Dec 22: "don't post photos"`)
    expect(current.roomImpressions[0].validUntil).toBe(end.toISOString())
    expect((await picture(GROUP, end)).text).not.toContain("don't post photos")
  })

  it.each([
    ["Asia/Tokyo", "2026-12-21T23:00:00Z", "2026-12-22T00:00:00Z", "Dec 22 at 8:00am Asia/Tokyo to Dec 22 at 9:00am Asia/Tokyo"],
    ["UTC", "2026-12-22T12:00:00Z", "2026-12-22T18:00:00Z", "Dec 22 at 12:00pm UTC to Dec 22 at 6:00pm UTC"],
    ["America/Los_Angeles", "2026-12-22T00:00:00Z", "2026-12-22T01:00:00Z", "Dec 21 at 4:00pm America/Los_Angeles to Dec 21 at 5:00pm America/Los_Angeles"],
    ["Asia/Tokyo", "2026-12-22T00:00:00Z", "2026-12-22T01:00:00Z", "Dec 22 at 9:00am Asia/Tokyo to Dec 22 at 10:00am Asia/Tokyo"],
    ["UTC", "2026-12-22T00:00:00Z", "2026-12-23T00:00:00Z", "Dec 22 at 12:00am UTC to Dec 23 at 12:00am UTC"],
    ["UTC", "2026-12-22T12:00:03Z", "2026-12-22T18:00:05Z", "Dec 22 at 12:00:03pm UTC to Dec 22 at 6:00:05pm UTC"],
    ["UTC", "2026-12-22T12:00:00Z", "2026-12-22T23:59Z", "Dec 22 at 12:00pm UTC to Dec 23 at 12:00am UTC"],
    ["UTC", "2026-12-22T12:00:00Z", "2026-12-22T23:59:59Z", "Dec 22 at 12:00pm UTC to Dec 23 at 12:00am UTC"],
  ])("shows a room limit's exact times in %s", async (zone, from, until, span) => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "time_zone", text: zone, askedBy: "theo", now: NOW })
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", from, until, askedBy: "theo", now: NOW })
    expect((await picture(GROUP)).text).toContain(`next: limit, in Theo's words, ${span}: "don't post photos"`)
  })

  it("keeps named days but does not mistake a timestamp correction for a day", async () => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "time_zone", text: "America/Los_Angeles", askedBy: "theo", now: NOW })
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", from: "2026-12-22", until: "2026-12-22", askedBy: "theo", now: NOW })
    expect((await picture(GROUP)).text).toContain(`Dec 22 to Dec 22: "don't post photos"`)
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", from: "2026-12-22T00:00:00Z", until: "2026-12-23T08:00:00Z", askedBy: "theo", now: NOW })
    expect((await picture(GROUP)).text).toContain(`Dec 21 at 4:00pm America/Los_Angeles to Dec 23 at 12:00am America/Los_Angeles: "don't post photos"`)
    for (const until of ["2026-12-22T23:59Z", "2026-12-22T23:59:59Z"]) {
      await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", from: "2026-12-22T00:00:00Z", until, askedBy: "theo", now: NOW })
      expect((await picture(GROUP)).text).toContain(`Dec 21 at 4:00pm America/Los_Angeles to Dec 23 at 12:00am America/Los_Angeles: "don't post photos"`)
    }
  })

  it.each([
    ["2026-12-22", undefined, "from Dec 22"],
    [undefined, "2026-12-22", "until Dec 22"],
    ["2026-12-22T00:00:00Z", undefined, "from Dec 22 at 12:00am UTC"],
    [undefined, "2026-12-23T00:00:00Z", "until Dec 23 at 12:00am UTC"],
  ])("shows a room limit with just one end of its span (%s, %s)", async (from, until, span) => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    await correctImpression(friends, living, { about: { room: GROUP }, kind: "limit", text: "don't post photos", from, until, askedBy: "theo", now: NOW })
    expect((await picture(GROUP)).text).toContain(`${span}: "don't post photos"`)
  })

  it("reads an older room limit's timestamps without guessing that midnight meant a whole day", async () => {
    await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    const old = newImpression({
      about: { room: GROUP }, kind: "limit", text: "don't post photos", basis: "stated", evidence: [], now: NOW,
      extra: { validFrom: "2026-12-22T00:00:00.000Z", validUntil: "2026-12-23T00:00:00.000Z" },
    })
    await living.updateImpressions({ room: GROUP }, () => [old])
    expect((await picture(GROUP)).text).toContain(`setter unknown; next: limit, in their words, Dec 22 at 12:00am UTC to Dec 23 at 12:00am UTC: "don't post photos"`)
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
      { type: "message", from: "theo", text: "[shared location: 12.3456,-65.4321 ±5m, at 2026-12-21T10:46:25Z; sharing indefinitely]", at: NOW.toISOString() },
    ])
    expect(first.whereabouts).toEqual([{ impressionId: expect.any(String), person: "theo", place: { lat: 12.35, lon: -65.43 }, at: "2026-12-21T10:46:25.000Z" }])
    const log = await living.getRoom(DM)
    expect(log!.observations[0].text).toBe("[shared location: 12.35,-65.43, at 2026-12-21T10:46:25Z; sharing indefinitely]")

    const second = await say(DM, "direct", [{ type: "message", from: "theo", text: "[shared location: 63.98,-22.6]", at: after(NOW, 1).toISOString() }])
    expect(second.whereabouts[0].at).toBe(after(NOW, 1).toISOString())
    expect(await living.getImpressions({ person: "theo" })).toHaveLength(1)
    expect((await picture(DM, after(NOW, 1.1))).text).toContain(`- Theo: shared their location near 64.0,-22.6, 6m ago.`)
    expect((await picture(DM, after(NOW, 96))).text).not.toContain("Who is where now")
  })

  it("ignores shares from the agent, from strangers it doesn't know, and non-messages", async () => {
    const r = await say(DM, "direct", [
      { type: "message", from: "agent", text: "[shared location: 1,1]" },
      { type: "message", from: "imessage-handle:+1nobody", text: "[shared location: 1,1]" },
      { type: "reaction", from: "theo", reaction: "👍", replyTo: "o1", text: "[shared location: 1,1]" },
      { type: "message", from: "theo", text: "no share here" },
    ])
    expect(r.whereabouts).toEqual([])
  })
})

describe("telling the agent about someone else", () => {
  it("lets family and friends tell, records who said it, and refuses the rest", async () => {
    const byPat = await correctImpression(friends, living, { about: { person: "vera" }, kind: "whereabouts", text: "away", askedBy: "pat" })
    expect(byPat).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about: { person: "vera" }, text: "x", askedBy: "juno" })).toMatchObject({ ok: false, status: "refused" })
    expect(await correctImpression(friends, living, { about: { person: "vera" }, kind: "time_zone", text: "America/Los_Angeles", askedBy: "theo" })).toMatchObject({ ok: false, status: "refused" })

    const hers = await correctImpression(friends, living, { about: { person: "vera" }, kind: "whereabouts", text: "at the library", askedBy: "vera", now: NOW })
    if (!hers.ok || !("after" in hers)) throw new Error("not saved")
    expect(hers.saved).toBe("Saved: Vera: at the library (Vera said, just now).")
    expect(await correctImpression(friends, living, { about: { person: "vera" }, text: "home", replaces: hers.after.id, askedBy: "theo" })).toMatchObject({ ok: false, status: "refused" })

    const his = await correctImpression(friends, living, { about: { person: "vera" }, kind: "whereabouts", text: "home", askedBy: "theo", now: NOW })
    if (!his.ok || !("after" in his)) throw new Error("not saved")
    const fixed = await correctImpression(friends, living, { about: { person: "vera" }, text: "home in Leeds", replaces: his.after.id, askedBy: "theo", now: NOW })
    expect(fixed).toMatchObject({ ok: true, status: "corrected", after: { kind: "whereabouts", saidBy: "theo", source: "said" } })
    // Theo can read what he said about Vera, and not what she said or what the agent thinks of her.
    const asked = await askImpressions(friends, living, { about: { person: "vera" }, askedBy: "theo", now: NOW })
    expect(asked.ok && asked.impressions.map((i) => i.text)).toEqual(["home in Leeds"])
    expect(await askImpressions(friends, living, { about: { person: "vera" }, askedBy: "juno" })).toMatchObject({ ok: false, status: "refused" })
  })

  it("checks relations, spans and the agent's own word", async () => {
    expect(await correctImpression(friends, living, { about: { person: "vera" }, kind: "relation", text: "Theo's sister" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "vera" }, kind: "relation", text: "Theo's sister", with: "ghost" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "vera" }, kind: "limit", text: "x", from: "soon" })).toMatchObject({ status: "invalid" })
    expect(await correctImpression(friends, living, { about: { person: "vera" }, kind: "limit", text: "x", from: "2026-12-22", until: "2026-12-21" })).toMatchObject({ status: "invalid" })

    const own = await correctImpression(friends, living, { about: { person: "vera" }, kind: "relation", text: "Theo's sister", with: "imessage-handle:+1theo", now: NOW })
    expect(own).toMatchObject({ ok: true, status: "added", after: { with: "theo", basis: "stated" }, saved: "Saved: Vera: Theo's sister (with Theo) (said outright, Dec 21)." })
    if (!own.ok || !("after" in own)) throw new Error("not saved")
    // Replacing a relation keeps who it is with.
    expect(await correctImpression(friends, living, { about: { person: "vera" }, text: "Theo's younger sister", replaces: own.after.id, now: NOW })).toMatchObject({ after: { with: "theo" } })

    const brief = await correctImpression(friends, living, { about: { person: "walt" }, kind: "limit", text: "no calls before noon", until: "2026-12-25", askedBy: "agent", now: NOW })
    expect(await correctImpression(friends, living, { about: { person: "walt" }, kind: "limit", text: "no calls tonight", until: "2026-12-21T23:00:00Z", now: NOW })).toMatchObject({ saved: expect.stringContaining("until Dec 21:") })
    expect(brief).toMatchObject({ saved: `Saved: Walt: limit, in their words, until Dec 25: "no calls before noon" (said outright, Dec 21).` })
    const room = await say(GROUP, "group", [{ type: "message", from: "theo", text: "hi" }])
    expect(room.ok).toBe(true)
    expect(await correctImpression(friends, living, { about: { room: GROUP }, kind: "norm", text: "be brief", askedBy: "theo", now: NOW })).toMatchObject({ ok: true, saved: "Saved: room imessage:family: be brief (Theo said, Dec 21)." })
    expect(await correctImpression(friends, living, { about: { room: GROUP }, kind: "norm", text: "be brief", askedBy: "pat" })).toMatchObject({ status: "refused" })
  })

  it("refuses a subject it doesn't know, and names a teller whose record is gone by their id", async () => {
    expect(await correctImpression(friends, living, { about: { person: "ghost" }, text: "x", askedBy: "theo" })).toMatchObject({ status: "not_found" })
    const told = newImpression({ about: { person: "theo" }, kind: "whereabouts", text: "home", basis: "stated", evidence: [], now: NOW, extra: { saidBy: "gone" } })
    await living.updateImpressions({ person: "theo" }, () => [told])
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
    expect((await picture(DM)).text).toContain("- Theo: home (gone said, just now).")
  })

  it("forgetting someone forgets where they are and who they are to people", async () => {
    await seedFamily()
    const r = await forget(friends, living, { about: { person: "vera" } })
    expect(r).toMatchObject({ ok: true, impressions: 3 })
  })

  it("takes the new fields through the MCP door", async () => {
    const r = await dispatchTool(friends, "correct", { person: "vera", kind: "whereabouts", text: "home", from: "2026-12-21", until: "2026-12-22", askedBy: "theo" }, undefined, undefined, undefined, undefined, { store: living })
    expect(r.isError).toBe(false)
    expect(r.result).toMatchObject({ ok: true, after: { validFrom: "2026-12-21T00:00:00.000Z", validUntil: "2026-12-23T00:00:00.000Z", saidBy: "theo" } })
  })
})

describe("reflect learns where people are, who they are to each other, and limits in their words", () => {
  it.each(["whereabouts", "limit"] as const)("keeps a reflected %s through the named local day", async (kind) => {
    await friends.put("subject", person("subject", "Subject", "friend"))
    await say(DM, "direct", [{ type: "message", from: "subject", timeZone: "America/Los_Angeles", text: "Please wait until the 29th.", at: NOW.toISOString() }])
    await reflect(friends, living, {
      room: DM,
      now: NOW,
      proposals: [{ op: "add", about: { person: "subject" }, kind, text: kind === "limit" ? "Please wait until the 29th." : "away", until: "2026-12-29", evidence: [{ room: DM, observationId: "o1" }] }],
    })
    const item = (await living.getImpressions({ person: "subject" }))[0]
    expect(item.validUntil).toBe("2026-12-30T08:00:00.000Z")
    expect(inSpan(item, new Date("2026-12-30T07:59:00Z"))).toBe(true)
    expect(inSpan(item, new Date("2026-12-30T08:00:00Z"))).toBe(false)
  })

  it.each(["whereabouts", "limit"] as const)("keeps a corrected %s through the named local day", async (kind) => {
    await friends.put("subject", person("subject", "Subject", "friend"))
    await say(DM, "direct", [{ type: "message", from: "subject", timeZone: "America/Los_Angeles", text: "Hello", at: NOW.toISOString() }])
    const result = await correctImpression(friends, living, { about: { person: "subject" }, askedBy: "subject", kind, text: "Away", until: "2026-12-29", now: NOW })
    expect(result).toMatchObject({ ok: true, after: { validUntil: "2026-12-30T08:00:00.000Z" }, saved: expect.stringContaining("until Dec 29") })
  })

  it("adds them from what one person said, and refuses what isn't so", async () => {
    await say(DM, "direct", [
      { type: "message", from: "theo", text: "I'm in Ireland till the 9th. Vera is my sister, she has my spare key. Don't text Vera.", at: NOW.toISOString() },
      { type: "message", from: "agent", text: "got it", at: after(NOW, 0.01).toISOString() },
    ])
    const ev = (id: string) => [{ room: DM, observationId: id }]
    const r = await reflect(friends, living, {
      room: DM,
      now: after(NOW, 1),
      proposals: [
        { op: "add", about: { person: "theo" }, kind: "whereabouts", text: "in Ireland", until: "2026-12-23", from: "2026-12-18", evidence: ev("o1") },
        { op: "add", about: { person: "vera" }, kind: "relation", with: "theo", text: "Theo's sister; has his spare key", until: "2026-12-32", evidence: ev("o1") },
        { op: "add", about: { person: "vera" }, kind: "limit", text: "Don't text Vera", until: "2026-12-22", evidence: ev("o1") },
        { op: "add", about: { person: "vera" }, kind: "limit", text: "Vera is unavailable", evidence: ev("o1") },
        { op: "add", about: { person: "vera" }, kind: "relation", text: "someone's sister", evidence: ev("o1") },
        { op: "add", about: { room: DM }, kind: "whereabouts", text: "Leeds", evidence: ev("o1") },
        { op: "add", about: { person: "vera" }, kind: "whereabouts", text: "home", evidence: ev("o2") },
        { op: "add", about: { person: "vera" }, kind: "whereabouts", text: "home", evidence: [...ev("o1"), ...ev("o2")] },
        { op: "add", about: { person: "vera" }, kind: "relation", with: "theo", text: "Theo's sister; has his spare key", evidence: ev("o1") },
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
    const vera = await living.getImpressions({ person: "vera" })
    expect(vera.map((i) => [i.kind, i.saidBy, i.basis, i.confirmations])).toEqual([
      ["relation", "theo", "stated", 1],
      ["limit", "theo", "stated", 0],
    ])
    // The last day they gave still counts.
    expect(vera[1].validUntil).toBe("2026-12-23T00:00:00.000Z")
    expect((await living.getImpressions({ person: "theo" }))[0]).toMatchObject({ validFrom: "2026-12-18T00:00:00.000Z", validUntil: "2026-12-24T00:00:00.000Z", source: "said" })
  })
})

describe("what the review caught", () => {
  it("never confirms the agent's private impression with someone else's words", async () => {
    const mine = newImpression({ about: { person: "vera" }, kind: "trait", text: "busy", basis: "inferred", evidence: [{ room: "x", observationId: "o1", at: NOW.toISOString(), quote: "secret" }], now: NOW })
    await living.updateImpressions({ person: "vera" }, () => [mine])
    const told = await correctImpression(friends, living, { about: { person: "vera" }, kind: "limit", text: "busy", askedBy: "theo", now: NOW })
    expect(told).toMatchObject({ status: "added", after: { kind: "limit", why: [] } })
    expect((await living.getImpressions({ person: "vera" })).find((i) => i.id === mine.id)).toMatchObject({ basis: "inferred", kind: "trait" })
  })

  it("says a lapsed thing anew, and confirming a trip to come keeps it whole", async () => {
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "home in Leeds", until: "2026-12-01", askedBy: "theo", now: day("2026-11-01") })
    const again = await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "home in Leeds", askedBy: "theo", now: NOW })
    expect(again).toMatchObject({ status: "added" })
    expect(again.ok && "after" in again && again.after.validUntil).toBeUndefined()
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "in Dublin", from: "2027-01-10", until: "2027-01-14", askedBy: "theo", now: NOW })
    const twice = await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "in Dublin", from: "2027-01-10", until: "2027-01-14", askedBy: "theo", now: NOW })
    expect(twice).toMatchObject({ status: "confirmed" })
    const dublin = (await living.getImpressions({ person: "theo" })).find((i) => i.text === "in Dublin")!
    expect(strengthAt(dublin, day("2027-01-11"))).toBeGreaterThan(0.9)
  })

  it("in reflect, only the person or someone trusted tells about others, and a limit can't be merged or worn down", async () => {
    await say(GROUP, "group", [
      { type: "message", from: "pat", text: "Vera is my sister. Don't text Vera.", at: NOW.toISOString() },
      { type: "message", from: "theo", text: "Don't call Vera unless it's urgent.", at: after(NOW, 0.01).toISOString() },
      { type: "message", from: "theo", text: `${"x".repeat(275)} stop now`, at: after(NOW, 0.02).toISOString() },
    ])
    const ev = (id: string) => [{ room: GROUP, observationId: id }]
    const r = await reflect(friends, living, {
      room: GROUP,
      now: after(NOW, 1),
      proposals: [
        { op: "add", about: { person: "vera" }, kind: "relation", with: "pat", text: "Pat's sister", evidence: ev("o1") },
        { op: "add", about: { person: "vera" }, kind: "limit", text: "don't call Vera", evidence: ev("o2") },
        { op: "add", about: { person: "vera" }, kind: "limit", text: "x", evidence: ev("o3") },
        { op: "add", about: { person: "vera" }, kind: "limit", text: "don't call vera unless it's urgent", evidence: ev("o2") },
      ],
    })
    if (r.status !== "reflected") throw new Error(r.status)
    expect(r.rejected.map((x) => x.reason)).toEqual([
      "a relation needs one person who said it, cited: the person themselves, or someone trusted as friend or family",
      "a limit must be a whole sentence someone said, in their exact words, quoted from the evidence",
      "a limit must be a whole sentence someone said, in their exact words, quoted from the evidence",
    ])
    const [limit] = await living.getImpressions({ person: "vera" })
    expect(limit.text).toBe("Don't call Vera unless it's urgent")
    const other = newImpression({ about: { person: "vera" }, kind: "trait", text: "kind", basis: "inferred", evidence: [], now: NOW })
    await living.updateImpressions({ person: "vera" }, (list) => [...list, other])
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
    expect(await forget(friends, living, { about: { person: "vera" }, impression: limit.after.id, askedBy: "juno" })).toMatchObject({ status: "refused" })
    expect(await forget(friends, living, { about: { person: "vera" }, impression: limit.after.id, askedBy: "theo" })).toMatchObject({ ok: true, impressions: 1 })
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "relation", with: "vera", text: "Vera's brother", askedBy: "theo", now: NOW })
    await forget(friends, living, { about: { person: "vera" } })
    expect((await living.getImpressions({ person: "theo" })).some((i) => i.kind === "relation")).toBe(false)
  })

  it("keeps a person's own words, the agent's notes and their clock out of rooms they aren't in", async () => {
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "in Ireland", askedBy: "theo", now: NOW })
    await correctImpression(friends, living, { about: { person: "vera" }, kind: "whereabouts", text: "home", now: NOW })
    await say("imessage:walt", "direct", [{ type: "message", from: "walt", text: "hi", timeZone: "America/New_York", at: NOW.toISOString() }])
    await say(GROUP, "group", [{ type: "message", from: "juno", text: "is Theo or Vera or Walt home?", at: NOW.toISOString() }])
    const group = await picture(GROUP, after(NOW, 0.01))
    expect(group.text).not.toMatch(/Ireland|home \(|New_York|there\./)
    expect(group.text).not.toContain("- Theo:")
    expect(group.text).not.toContain("- Vera:")
    expect(group.text).toContain("- Walt: where they are isn't known; ask.")
    await say("imessage:juno", "direct", [{ type: "message", from: "juno", text: "is Vera home?", at: NOW.toISOString() }])
    expect((await picture("imessage:juno", after(NOW, 0.01))).text).toContain("- Vera: home (said outright, just now).")
  })

  it("keeps the newest share, never one from the future", async () => {
    const future = await say(DM, "direct", [{ type: "message", from: "theo", text: "[shared location: 1,1 at 2099-01-01T00:00:00Z]", at: NOW.toISOString() }])
    expect(future.whereabouts[0].at).toBe(NOW.toISOString())
    const older = await say(DM, "direct", [{ type: "message", from: "theo", text: "[shared location: 2,2 at 2026-12-01T00:00:00Z]", at: after(NOW, 1).toISOString() }])
    expect(older.whereabouts).toEqual([])
  })

  it("answers a person about themselves with the limits they set, as quotes", async () => {
    await correctImpression(friends, living, { about: { person: "vera" }, kind: "limit", text: "don't call before 9", askedBy: "vera", now: day("2026-12-20") })
    const r = await askImpressions(friends, living, { about: { person: "vera" }, askedBy: "vera", now: NOW })
    expect(r.ok && r.summary).toBe(`limit, in Vera's words: "don't call before 9" (Vera said, Dec 20)`)
  })
})

describe("don't tell Vera, it's a surprise (#1013, #1015)", () => {
  const VERA = "imessage:vera"
  const vera = { person: "vera" }
  const words = "don't tell her, it's a surprise"
  const ev = (id: string, room = DM) => [{ room, observationId: id }]
  /** Theo's chat and Vera's, read by a model that files the limit about Vera. Returns the brief it read. */
  async function learn(name = "Vera") {
    await friends.put("vera", person("vera", name, "family"))
    await say(DM, "direct", [
      { type: "message", from: "theo", text: `${name.split(" ")[0]} is getting a red bike.`, at: NOW.toISOString() },
      { type: "message", from: "theo", text: `It's in the garage. ${words}`, at: NOW.toISOString() },
    ])
    let prompt = ""
    await reflect(friends, living, { room: DM, now: NOW }, async (request) => {
      prompt = request.prompt
      return JSON.stringify([
        { op: "add", about: vera, kind: "limit", text: `"${words}"`, evidence: ev("o2") },
        { op: "add", about: vera, kind: "follow_up", text: "ask how she likes the red bike", evidence: ev("o1") },
        { op: "add", about: vera, kind: "matters", text: "the garage", evidence: ev("o2") },
      ])
    })
    await say(VERA, "direct", [{ type: "message", from: "vera", text: "I love cycling", at: NOW.toISOString() }])
    await reflect(friends, living, { room: VERA, now: NOW, proposals: [{ op: "add", about: vera, kind: "matters", text: "cycling", evidence: ev("o1", VERA) }] })
    const limit = (await living.getImpressions(vera)).find((i) => i.kind === "limit")!
    return { prompt, limit }
  }

  it("gives the brief the id of someone only named, by first name too, and shows the limit in her chat", async () => {
    const { prompt, limit } = await learn("Vera Lopez")
    expect(prompt).toContain('Vera Lopez = "vera"')
    expect(prompt).not.toContain("Walt")
    expect(limit).toMatchObject({ about: vera, saidBy: "theo", text: words })
    expect((await picture(VERA)).text).toContain(`About Vera Lopez, limit, in Theo's words: "${words}"`)
  })

  it("holds back its words, and what could give it away, when she asks, and says so", async () => {
    await learn()
    const r = await askImpressions(friends, living, { about: vera, askedBy: "vera", now: NOW })
    expect(r.ok && r.impressions.map((i) => i.text)).toEqual(["cycling"])
    expect(r.ok && r.summary).toContain("Left out: 3 they may not see.")
    expect(JSON.stringify(r)).not.toMatch(/red bike|surprise|garage/)
  })

  it("keeps it out of a room's impressions and the agent's own notes too, but not what she said herself", async () => {
    await learn()
    await reflect(friends, living, { room: VERA, now: NOW, proposals: [{ op: "add", about: { room: VERA }, kind: "norm", text: "no red bike talk", evidence: ev("o1") }, { op: "add", about: { room: VERA }, kind: "norm", text: "be brief", evidence: ev("o1", VERA) }] })
    const room = await askImpressions(friends, living, { about: { room: VERA }, askedBy: "vera", now: NOW })
    expect(room.ok && room.impressions.map((i) => i.text)).toEqual(["be brief"])
    const note = await correctImpression(friends, living, { about: vera, text: "will love the red bike", now: NOW })
    if (!note.ok || !("after" in note)) throw new Error("no note")
    expect(await correctImpression(friends, living, { about: vera, text: "what?", replaces: note.after.id, askedBy: "vera" })).toMatchObject({ status: "refused" })
    await correctImpression(friends, living, { about: vera, kind: "limit", text: "don't call before 9", askedBy: "vera", now: NOW })
    const r = await askImpressions(friends, living, { about: vera, askedBy: "vera", now: NOW })
    expect(r.ok && r.impressions.map((i) => i.text).sort()).toEqual(["cycling", "don't call before 9"])
  })

  it("holds one that starts later, and lets go of one that has ended", async () => {
    const set = (from: string, until: string) => correctImpression(friends, living, { about: vera, kind: "limit", text: words, from, until, askedBy: "theo", now: NOW })
    await set("2026-12-01", "2026-12-05")
    expect(await askImpressions(friends, living, { about: vera, askedBy: "vera", now: NOW })).toMatchObject({ summary: "No impressions yet." })
    await set("2026-12-23", "2026-12-25")
    expect(await askImpressions(friends, living, { about: vera, askedBy: "vera", now: NOW })).toMatchObject({ summary: expect.stringContaining("Left out: 1") })
  })

  it("takes a curly apostrophe for a straight one, finds names in scripts without spaces, and survives a record with no name", async () => {
    await friends.put("ming", person("ming", "小明", "family"))
    await friends.put("blank", person("blank", "", "stranger"))
    await say(DM, "direct", [{ type: "message", from: "theo", text: "别告诉小明. Don’t tell Vera", at: NOW.toISOString() }])
    await reflect(friends, living, { room: DM, now: NOW }, async ({ prompt }) => {
      expect(prompt).toContain('小明 = "ming"')
      expect(prompt).not.toContain('"blank"')
      return JSON.stringify([{ op: "add", about: vera, kind: "limit", text: "Don't tell Vera", evidence: ev("o1") }])
    })
    expect(await living.getImpressions(vera)).toMatchObject([{ kind: "limit", text: "Don’t tell Vera" }])
    ;(friends as { listAll?: unknown }).listAll = undefined
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi 小明", at: after(NOW, 1).toISOString() }])
    expect(await reflect(friends, living, { room: DM, now: after(NOW, 1) })).toMatchObject({ prompt: expect.not.stringContaining('"ming"') })
  })

  it("goes by her id when it is given her name", async () => {
    const store = new FileFriendStore(join(dir, "people"))
    await store.put("m1", person("m1", "Vera Lopez", "family"))
    await store.put("a1", person("a1", "Theo", "family"))
    await dispatchTool(store, "correct", { person: "Vera Lopez", kind: "limit", text: words, askedBy: "a1" }, undefined, undefined, undefined, undefined, { store: living })
    expect(await living.getImpressions({ person: "m1" })).toMatchObject([{ saidBy: "a1", text: words }])
  })

  it("stays, with the message that set it, when she asks to forget or replace it", async () => {
    const { limit } = await learn()
    const refused = { ok: false, status: "refused", message: expect.stringContaining("it stays") }
    expect(await forget(friends, living, { about: vera, impression: limit.id, askedBy: "vera" })).toMatchObject(refused)
    expect(await correctImpression(friends, living, { about: vera, text: "tell me", replaces: limit.id, askedBy: "vera" })).toMatchObject(refused)
    expect(await forget(friends, living, { about: vera, askedBy: "vera" })).toMatchObject({ ok: true, impressions: 3, stays: expect.stringContaining("and limits someone else set: 1;") })
    expect(await living.getImpressions(vera)).toMatchObject([{ id: limit.id, evidence: [{ observationId: "o2" }] }])
    expect((await living.getRoom(DM))!.observations.map((o) => o.id)).toEqual(["o2"])
  })

  it("is whoever set it's to read, change and lift", async () => {
    const { limit } = await learn()
    const r = await askImpressions(friends, living, { about: vera, askedBy: "theo", now: NOW })
    expect(r.ok && r.impressions.map((i) => i.text)).toEqual([words])
    const changed = await correctImpression(friends, living, { about: vera, text: "don't tell her until Sunday", replaces: limit.id, askedBy: "theo", now: NOW })
    if (!changed.ok || !("after" in changed)) throw new Error("not changed")
    expect(await forget(friends, living, { about: vera, askedBy: "theo" })).toMatchObject({ status: "refused" })
    expect(await forget(friends, living, { about: vera, impression: changed.after.id, askedBy: "theo" })).toMatchObject({ ok: true, impressions: 1 })
    expect((await askImpressions(friends, living, { about: vera, askedBy: "vera", now: NOW }))).toMatchObject({ summary: expect.stringContaining("red bike") })
  })

  it("lets a dream file one saved about the wrong person again, from the message it cites", async () => {
    await say(DM, "direct", [{ type: "message", from: "theo", text: `Vera is getting a bike. ${words}`, at: NOW.toISOString() }])
    const about = (id: string, text: string) => [{ op: "add", about: { person: id }, kind: "limit", text, evidence: ev("o1") }]
    await reflect(friends, living, { room: DM, now: NOW, proposals: about("theo", words) })
    await reflect(friends, living, { depth: "deep", now: NOW }, async ({ prompt }) => {
      expect(prompt).toContain('"observationId":"o1"')
      expect(prompt).toContain('Vera = "vera"')
      return JSON.stringify(about("vera", `Vera is getting a bike. ${words}`))
    })
    expect(await living.getImpressions(vera)).toMatchObject([{ kind: "limit", saidBy: "theo" }])
  })
})

describe("don't text Vera: a limit that isn't secret (#1018)", () => {
  const vera = { person: "vera" }
  const ask = (askedBy = "vera") => askImpressions(friends, living, { about: vera, askedBy, now: NOW })
  const limits = async () => (await living.getImpressions(vera)).filter((i) => i.kind === "limit")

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
    expect(seen.ok && seen.summary).toContain(`"don't call Vera at work"`)
    expect(seen.ok && seen.summary).not.toContain("Left out")
  })

  it("stays when she asks to forget or replace it, without a word about anything being kept back", async () => {
    await dispatchTool(friends, "correct", { person: "vera", kind: "limit", text: "don't text Vera", askedBy: "theo", secret: false }, undefined, undefined, undefined, undefined, { store: living })
    const [limit] = await limits()
    const stays = "only whoever said it can change or lift it"
    expect(await forget(friends, living, { about: vera, impression: limit.id, askedBy: "vera" })).toEqual({ ok: false, status: "refused", message: `it stays: ${stays}` })
    expect(await correctImpression(friends, living, { about: vera, text: "text me", replaces: limit.id, askedBy: "vera" })).toMatchObject({ message: `it stays: ${stays}` })
    const all = await forget(friends, living, { about: vera, askedBy: "vera" })
    expect(all.ok && all.stays).toMatch(new RegExp(`limits someone else set: 1; ${stays}$`))
    expect(await limits()).toHaveLength(1)
  })

  it("doesn't loosen a secret one beside it, and a limit once secret stays so", async () => {
    await say(DM, "direct", [{ type: "message", from: "theo", text: "don't text Vera. don't tell Vera about the bike", at: NOW.toISOString() }])
    const add = (text: string, secret?: boolean) => ({ op: "add", about: vera, kind: "limit", text, secret, evidence: [{ room: DM, observationId: "o1" }] })
    const pass = (...proposals: unknown[]) => reflect(friends, living, { room: DM, now: NOW, depth: "deep", proposals })
    await pass(add("don't text Vera", false), add("don't tell Vera about the bike", true))
    await pass(add("don't tell Vera about the bike", false), add("don't text Vera", false))
    expect((await limits()).map((i) => i.secret)).toEqual([false, true])
    expect(await ask()).toMatchObject({ impressions: [], summary: expect.stringContaining("Left out: 2") })
    const [open] = await limits()
    expect(await forget(friends, living, { about: vera, impression: open.id, askedBy: "vera" })).toMatchObject({ message: expect.stringContaining("kept back") })
  })

  it("is judged anew when it is said again, since a secret can come with it, and stays secret in new words", async () => {
    await say(DM, "direct", [{ type: "message", from: "theo", text: "don't text Vera. we're planning her party", at: NOW.toISOString() }])
    const evidence = [{ room: DM, observationId: "o1" }]
    const tell = async (text: string, more: object = {}) => {
      const r = await correctImpression(friends, living, { about: vera, text, askedBy: "theo", now: NOW, ...more })
      if (!r.ok || !("after" in r)) throw new Error("not saved")
      return r.after
    }
    const again: ((id: string) => Promise<unknown>)[] = [
      () => tell("don't text Vera", { kind: "limit" }),
      (id) => reflect(friends, living, { depth: "deep", now: NOW, proposals: [{ op: "confirm", impression: id, evidence }] }),
      () => reflect(friends, living, { depth: "deep", now: NOW, proposals: [{ op: "add", about: vera, kind: "limit", text: "don't text Vera", evidence }] }),
    ]
    for (const repeat of again) {
      const open = await tell("don't text Vera", { secret: false })
      expect(open).toMatchObject({ kind: "limit", secret: false })
      await repeat(open.id)
      expect(await ask()).toMatchObject({ impressions: [], summary: expect.stringContaining("kept back") })
    }
    const secret = await tell("don't tell Vera", { secret: true })
    expect(await tell("don't tell her a thing", { replaces: secret.id })).toMatchObject({ kind: "limit", secret: true })
  })

  it("says nothing is kept back when someone else asks about her and no limit is secret", async () => {
    await seedFamily()
    await correctImpression(friends, living, { about: vera, text: "funny", askedBy: "walt", now: NOW })
    await living.updateImpressions(vera, (list) => list.filter((i) => i.kind !== "limit"))
    const r = await ask("walt")
    expect(r.ok && r.summary).toContain("Left out: 2 they may not see.")
    expect(r.ok && r.summary).not.toContain("kept back")
  })
})

describe("on a live agent's rooms", () => {
  it("puts a trip ahead of a home base said after it, while the trip lasts", async () => {
    // The trip first, then the home base, seconds apart.
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "in Ireland", from: "2026-12-18", until: "2026-12-23T01:00:00Z", askedBy: "theo", now: NOW })
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "home in Leeds", askedBy: "theo", now: after(NOW, 0.001) })
    await say(DM, "direct", [{ type: "message", from: "theo", text: "the heater stopped", at: NOW.toISOString() }])
    expect((await picture(DM, after(NOW, 0.01))).text).toContain("- Theo: in Ireland, Dec 18 to Dec 23 (Theo said, just now).")
    expect((await picture(DM, day("2026-12-24"))).text).toContain("- Theo: home in Leeds (Theo said, Dec 21).")
    // Two trips at once: the one that started last is where he is.
    await correctImpression(friends, living, { about: { person: "walt" }, kind: "whereabouts", text: "in Ireland", from: "2026-12-18", until: "2026-12-23", askedBy: "walt", now: day("2026-12-15") })
    await correctImpression(friends, living, { about: { person: "walt" }, kind: "whereabouts", text: "in Dublin", from: "2026-12-20", until: "2026-12-22", askedBy: "walt", now: day("2026-12-15") })
    await say("imessage:walt", "direct", [{ type: "message", from: "walt", text: "hi", at: NOW.toISOString() }])
    expect((await picture("imessage:walt", after(NOW, 0.01))).text).toContain("- Walt: in Dublin, Dec 20 to Dec 22 (Walt said, Dec 15).")
    // Between two with no end, the one said last wins.
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "at the studio", askedBy: "theo", now: day("2026-12-24") })
    expect((await picture(DM, after(day("2026-12-24"), 1))).text).toContain("- Theo: at the studio (Theo said, 1h ago).")
  })

  it("leaves agents out, takes the most trusted of two records with one name, and stays quiet when nothing physical is said", async () => {
    await friends.put("stray-theo", person("stray-theo", "theo", "stranger"))
    await friends.put("ouroboros", person("ouroboros", "Ouroboros", "family", [], { externalIds: [{ provider: "a2a", externalId: "did:key:z", linkedAt: NOW.toISOString() }] }))
    await correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text: "in Ireland", askedBy: "theo", now: NOW })
    const A2A = "a2a:did:key:z"
    await say(A2A, "direct", [{ type: "message", from: "ouroboros", text: "Nothing's stuck. Theo's export is done.", at: NOW.toISOString() }])
    const quiet = await picture(A2A, after(NOW, 0.01))
    expect(quiet.text).not.toContain("Who is where now")
    expect(quiet.whereabouts.map((w) => [w.name, w.hidden])).toEqual([["Theo", true]])
    await say(A2A, "direct", [{ type: "message", from: "ouroboros", text: "the heater stopped; can Theo restart it?", at: after(NOW, 0.02).toISOString() }])
    const physical = await picture(A2A, after(NOW, 0.03))
    expect(physical.text).not.toContain("Who is where now")
  })
})

// A place someone is only passing through stops being where they are once they have set off.
describe("setting off", () => {
  const GATE = "at Dublin station, past the barrier, boarding now"
  const told = (text: string, now: Date, extra: { from?: string; until?: string } = {}) =>
    correctImpression(friends, living, { about: { person: "theo" }, kind: "whereabouts", text, askedBy: "theo", now, ...extra })
  const theo = async (now: Date) => (await picture(DM, now)).whereabouts.find((w) => w.friendId === "theo")!

  beforeEach(async () => {
    await say(DM, "direct", [{ type: "message", from: "theo", text: "hi", at: NOW.toISOString() }])
  })

  it("is where they are at 10 minutes and only last known, with its age, at 2 hours, whatever end it was given", async () => {
    await told("in Dublin, Smithfield", day("2026-12-15"), { from: "2026-12-18", until: "2026-12-24" })
    for (const until of [undefined, after(NOW, 1.5).toISOString(), "2026-12-23"]) {
      await told(GATE, NOW, until ? { until } : {})
      expect((await picture(DM, after(NOW, 1 / 6))).text).toMatch(/- Theo: at Dublin station, past the barrier, boarding now(, until Dec \d+)? \(Theo said, 10m ago\)\./)
      expect(await theo(after(NOW, 1 / 6))).toMatchObject({ where: { text: GATE } })
      const later = await picture(DM, after(NOW, 2))
      expect(later.text).toContain(`- Theo: last known, Theo said 2h ago: ${GATE}; likely moved on since; ask or read their messages.`)
      // Setting off ended the trip: the trip isn't offered as where he is instead.
      expect(later.text).not.toContain("Smithfield")
      expect(await theo(after(NOW, 2))).toMatchObject({ lastKnown: { text: GATE, movedOn: true } })
      expect(await theo(after(NOW, 2))).not.toHaveProperty("where")
      await living.updateImpressions({ person: "theo" }, (list) => list.filter((i) => i.text !== GATE))
    }
  })

  it("gives way to anything said since, and fades in about two days", async () => {
    await told("home in Leeds", day("2026-11-01"))
    await told(GATE, NOW)
    expect((await picture(DM, after(NOW, 1 + 2 / 3))).text).toContain("last known, Theo said 1h40m ago")
    expect((await picture(DM, after(NOW, 26))).text).toContain("last known, Theo said 1d ago")
    expect((await picture(DM, after(NOW, 60))).text).toContain("- Theo: home in Leeds (Theo said, Nov 1).")
    // Even a trip whose dates still run: he left it.
    await told("in Dublin", day("2026-12-15"), { from: "2026-12-18", until: "2026-12-24" })
    await told("at the studio", after(NOW, 9))
    expect((await picture(DM, after(NOW, 11))).text).toContain("- Theo: at the studio (Theo said, 2h ago).")
  })

  it("counts from when it starts, and a home stays current", async () => {
    await told("home in Leeds", NOW)
    expect((await picture(DM, after(NOW, 2))).text).toContain("- Theo: home in Leeds (Theo said, 2h ago).")
    expect((await picture(DM, after(NOW, 24 * 7))).text).toContain("- Theo: home in Leeds (Theo said, Dec 21).")
    await told("flying out", NOW, { from: after(NOW, 5).toISOString() })
    expect(await theo(after(NOW, 2))).toMatchObject({ where: { text: "home in Leeds" }, next: { text: "flying out" } })
    expect(await theo(after(NOW, 5.5))).toMatchObject({ where: { text: "flying out" } })
    expect(await theo(after(NOW, 7))).toMatchObject({ lastKnown: { text: "flying out" } })
  })

  it("dates from when it was said, however late reflection learns, confirms or merges it", async () => {
    const evidence = [{ room: DM, observationId: "o1" }]
    const pass = (hours: number, proposal: Record<string, unknown>) => reflect(friends, living, { depth: "deep", now: after(NOW, hours), proposals: [{ evidence, ...proposal }] })
    const add = { op: "add", about: { person: "theo" }, kind: "whereabouts", text: GATE }
    await pass(3, add)
    await pass(4, add)
    const [first] = await living.getImpressions({ person: "theo" })
    await pass(5, { op: "confirm", impression: first.id })
    await told("at the station", NOW)
    const second = (await living.getImpressions({ person: "theo" })).find((i) => i.id !== first.id)!
    expect(await pass(6, { op: "merge", impressions: [first.id, second.id] })).toMatchObject({ applied: { merged: 1 }, rejected: [] })
    const kept = await living.getImpressions({ person: "theo" })
    expect(kept.map((i) => [i.text, i.lastConfirmedAt])).toEqual([[GATE, NOW.toISOString()]])
    expect(await theo(after(NOW, 6))).toMatchObject({ lastKnown: { text: GATE } })
  })

  it("knows a departure from a place to be, and from a plan to leave", () => {
    const transit = (text: string) => isTransit({ kind: "whereabouts", text })
    for (const text of [GATE, "at the gate", "gate B12", "boarding now", "flying out", "on the way home", "on his way to Walt's", "at Penn Station", "leaving the office", "leaving now, back Friday", "on a plane", "in an Uber", "heading home", "just left the office", "driving home"]) {
      expect([text, transit(text)]).toEqual([text, true])
    }
    for (const text of ["home in Leeds", "in Dublin, leaving Friday", "in Dublin, flying home on the 9th", "in Dublin, leaving Jan 14", "in Dublin, leaving in two days", "at the fire station", "flying out in 3 days", "on a road trip in Utah", "living by the gate", "at boarding school", "near Golden Gate Park", "at the studio"]) {
      expect([text, transit(text)]).toEqual([text, false])
    }
    expect(isTransit({ kind: "limit", text: "no calls while boarding" })).toBe(false)
    expect(isTransit({ kind: "whereabouts" })).toBe(false)
  })
})

describe("the math of spans", () => {
  const base = newImpression({ about: { person: "theo" }, kind: "whereabouts", text: "x", basis: "stated", evidence: [], now: NOW })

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
    const msg = (text: string) => ({ id: "o1", at: NOW.toISOString(), type: "message" as const, from: "theo", text })
    expect(touchesPhysical([msg("the heater stopped")])).toBe(true)
    expect(touchesPhysical([msg("can someone let the plumber in")])).toBe(true)
    expect(touchesPhysical([msg("what a game last night")])).toBe(false)
    expect(touchesPhysical([{ id: "o2", at: NOW.toISOString(), type: "rest", from: "agent" }])).toBe(false)
  })
})
