// Two copies of one agent that share a bundle through git (#994). They are merged with the command Ouro's bundle sync
// uses, and everyone here is made up.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { FileLivingStore, correctImpression, forget, observe } from "../index"
import type { Impression, ObserveEvent } from "../index"
import { newImpression } from "../living/impressions"
import { joinCounts, joinImpressions, joinRoom, joinState, parseLines, renderLines } from "../living/join"
import type { CountLine, ImpressionLine, RoomLine } from "../living/join"
import type { Observation, PersonRhythm } from "../living/types"
import { FileFriendStore } from "../store-file"

const T0 = new Date("2026-12-20T16:00:00.000Z")
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000).toISOString()
const ROOM = "group:hikes"
const PAT = { person: "pat" }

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
    this.friends = new FileFriendStore(this.friendsDir)
    return this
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
  await a.friends.put("pat", { id: "pat", name: "Pat", role: "friend", trustLevel: "friend", externalIds: [], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: at(0), updatedAt: at(0), schemaVersion: 1 } as never)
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
    await b.living.updateRoom(ROOM, (room) => ({ ...room!, lastReflectedAt: at(4), briefedUntil: at(4) }))
    expect(sync(a, b)).toEqual([])
    const room = (await a.living.getRoom(ROOM))!
    expect(room.lastReflectedAt).toBe(at(4))
    expect(room.briefedUntil).toBeUndefined()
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

describe("files an older version wrote", () => {
  const seen = (id: string, text: string, minutes: number): Observation => ({ id, at: at(minutes), type: "message", from: "pat", text })
  /** What 0.1.0-alpha.58 kept, one JSON value to a file. */
  function older(copy: Copy, observations: Observation[], impressions: Impression[], messages: number) {
    const save = (dir: string, name: string, value: unknown) => {
      mkdirSync(copy.file(dir), { recursive: true })
      writeFileSync(copy.file(dir, name), JSON.stringify(value, null, 2) + "\n")
    }
    save("_rooms", "4be31e72d9f0a1b2c3d4e5f60718293a.json", { id: ROOM, kind: "group", name: "Hikes", observations, seq: observations.length, createdAt: at(0), updatedAt: at(messages) })
    save("_impressions", "95cb07c28477e24aede2fe8ec07380a2.json", impressions)
    save("_living", "state.json", { dreamEveryHours: 6, lastDreamAt: at(messages) })
    const utcHourCounts = new Array(24).fill(0)
    utcHourCounts[16] = messages
    save("_rhythms", "pat.json", { schemaVersion: 1, friendId: "pat", timeZone: "Europe/Dublin", timeZoneBasis: "stated", timeZoneSource: "person", quietHours: { start: 1 }, utcHourCounts, messages, activeDays: 1, lastDay: 20807, lastSeenAt: at(messages), updatedAt: at(messages) })
  }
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
    expect(JSON.parse(readFileSync(c.file("_rhythms", "pat.json"), "utf8"))).toEqual({ schemaVersion: 1, friendId: "pat", timeZone: "Europe/Dublin", timeZoneBasis: "stated", timeZoneSource: "person" })
    expect(await d.living.getState()).toEqual({ dreamEveryHours: 6, lastDreamAt: at(3) })
  })

  it("settles by itself once a copy still on the older version updates", async () => {
    c.open()
    await c.living.listImpressions()
    older(d, first, [early, thought("d thinks", { id: "i-d" })], 1)
    expect(sync(c, d)).toEqual(["friends/_impressions/95cb07c28477e24aede2fe8ec07380a2.json"])
    d.open()
    await d.living.listImpressions()
    expect(sync(c, d)).toEqual([])
    expect((await c.living.listImpressions()).map((item) => item.text)).toEqual(["likes early starts", "d thinks"])
  })

  it("tells a forgotten message from another that had its number", () => {
    const head = { room: ROOM, kind: "group" as const, createdAt: at(0) }
    const lines = (forgotten: object[]) => [head, seen("o2", "theirs", 3), ...forgotten] as RoomLine[]
    const gone = joinRoom([head, seen("o2", "mine", 2)])!
    expect(gone.room.observations).toHaveLength(1)
    expect(joinRoom([...lines([]), seen("o2", "mine", 2), seen("o2", "mine", 2)])!.room.observations.map((o) => o.text)).toEqual(["mine", "theirs"])
    expect(joinRoom([seen("o2", "mine", 2)])).toBeNull()
    expect(joinRoom([head, seen("o2", "mine", 2), { ...seen("o2", "at once", 2), from: "juno" }])!.room.observations).toHaveLength(2)
  })

  it("reads a zone a harness wrote, with or without counts beside it", async () => {
    mkdirSync(a.file("_rhythms"), { recursive: true })
    writeFileSync(a.file("_rhythms", "juno.json"), JSON.stringify({ schemaVersion: 1, friendId: "juno", timeZone: "Asia/Tokyo", updatedAt: at(1) }))
    expect(await a.living.getRhythm("juno")).toMatchObject({ timeZone: "Asia/Tokyo", messages: 0, updatedAt: at(1) })
    writeFileSync(a.file("_rhythms", "kit.json"), JSON.stringify({ friendId: "kit", utcHourCounts: "?" }))
    expect(await a.living.getRhythm("kit")).toMatchObject({ messages: 0, activeDays: 0 } satisfies Partial<PersonRhythm>)
    writeFileSync(a.file("_living", "state.json"), JSON.stringify({ dreamEveryHours: 3 }))
    expect(await a.living.getState()).toEqual({ dreamEveryHours: 3 })
  })
})

describe("the files themselves", () => {
  it("says which file it can't read", async () => {
    mkdirSync(a.file("_living", "state.jsonl"), { recursive: true })
    await expect(a.living.getState()).rejects.toThrow("EISDIR")
  })

  it("keeps every wording when three copies reworded one in a circle", () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8)
    const circle = [["x", "y"], ["y", "z"], ["z", "x"]].map(([text, was], n) => thought(text, { id: "i", was: [hash(was)], lastConfirmedAt: at(n) }))
    expect(joinImpressions(circle).impressions.map((item) => item.text).sort()).toEqual(["x", "y", "z"])
  })

  it("keeps a wording forgotten after both were kept, and one limit's secrecy when both sides agree on it", async () => {
    const both = [thought("x", { id: "i", lastConfirmedAt: at(1) }), thought("y", { id: "i" })]
    const older = joinImpressions(both).impressions[1]
    expect(joinImpressions([...both, { id: older.id, forgotten: at(2) }]).impressions).toMatchObject([{ id: "i", text: "x" }])
    // Each side reworded it from the same words, then both said the same thing.
    const said = (n: number): Impression => thought("z", { id: "i", kind: "limit", secret: false, was: [`w${n}`], confirmations: n })
    expect(joinImpressions([said(1), said(2)]).impressions).toMatchObject([{ secret: false, confirmations: 2, was: ["w1", "w2"] }])
    expect(joinImpressions([said(1), { ...said(2), secret: true }]).impressions).toMatchObject([{ secret: true }])
  })

  it("asks git to keep both sides' lines, once, beside what the bundle already asks", () => {
    const file = a.file(".gitattributes")
    const asked = readFileSync(file, "utf8")
    expect(asked.split("\n")).toContain("_impressions/*.jsonl merge=union")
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
    // Reworded there and back on each side.
    const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8)
    const flipped = [thought("x", { id: "i", was: [hash("y")] }), thought("y", { id: "i", was: [hash("x")] })]
    expect(same<ImpressionLine>((lines) => joinImpressions(lines).impressions.map((item) => item.text), flipped)).toEqual(["x"])
    const head = (name: string, more = {}) => ({ room: ROOM, kind: "group" as const, name, createdAt: at(0), ...more })
    const heard = (text: string): Observation => ({ id: "m1", at: at(1), type: "message", from: "pat", text })
    const room = (lines: RoomLine[]) => joinRoom(lines)!.room
    expect(same<RoomLine>(room, [head("A"), head("B"), heard("a"), heard("b")])).toMatchObject({ name: "A", observations: [{ text: "a" }] })
    expect(same<RoomLine>(room, [head("A", { timeZone: "Asia/Tokyo" }), head("B", { timeZone: "Europe/Dublin", timeZoneAt: at(1) })])).toMatchObject({ timeZone: "Europe/Dublin" })
    const count = (since: string, messages: number) => ({ copy: "c", since, utcHourCounts: new Array(24).fill(0), messages, activeDays: 1 })
    expect(same<CountLine>((lines) => joinCounts(lines).counts, [count(at(1), 9), count(at(2), 2)])).toMatchObject([{ since: at(2), messages: 2 }])
  })

  it("comes to the same whichever side is read first", () => {
    const lines: ImpressionLine[] = [
      thought("one", { id: "i" }),
      thought("two", { id: "i", lastConfirmedAt: at(2) }),
      thought("three", { id: "i", lastConfirmedAt: at(1) }),
      { ...thought("four", { id: "k" }), formedAt: at(1) },
      { ...thought("four", { id: "k" }), formedAt: at(2), secret: false },
      { id: "gone", forgotten: at(4) },
      { id: "gone", forgotten: at(3) },
    ]
    const read = (order: ImpressionLine[]) => {
      const { impressions, forgotten } = joinImpressions(order)
      return { impressions: impressions.sort((x, y) => x.id.localeCompare(y.id)), forgotten }
    }
    expect(read([...lines].reverse())).toEqual(read(lines))
    expect(read([...lines, ...lines])).toEqual(read(lines))
    expect(read(lines).impressions.map((item) => item.text).sort()).toEqual(["four", "one", "three", "two"])
    expect(read(lines).forgotten).toEqual([{ id: "gone", forgotten: at(3) }])
  })
})
