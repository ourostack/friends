import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { FileFriendStore, FileLivingStore, askImpressions, correctImpression, perceive, reflect } from "../index"
import { observe } from "./_told"
import type { FriendRecord, Impression, ObserveEvent } from "../index"
import { newImpression } from "../living/impressions"
import { joinImpressions } from "../living/join"
import { onTopic } from "../living/kinds"
import { endOfDay } from "../living/clock"
import { dispatchTool } from "../mcp/dispatch"

vi.mock("../living/observation-id", () => import("./_numbered-observations"))

const T0 = new Date("2026-12-20T16:00:00.000Z")
const days = (n: number) => new Date(T0.getTime() + n * 86_400_000)
const NORA = { person: "nora" }
const CHAT = "direct:nora"
const TEAM = "group:team"

let dir: string
let living: FileLivingStore
let friends: FileFriendStore

const record = (id: string, name: string): FriendRecord => ({
  id, name, trustLevel: "friend", externalIds: [], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0,
  createdAt: T0.toISOString(), updatedAt: T0.toISOString(), schemaVersion: 1,
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "friends-topics-"))
  living = new FileLivingStore(dir)
  friends = new FileFriendStore(dir)
  for (const [id, name] of [["nora", "Nora"], ["kit", "Kit"], ["frank", "Frank"]]) await friends.put(id, record(id, name))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const heard = async (room: string, from: string, text: string, now = T0) => {
  const events: ObserveEvent[] = [{ type: "message", from, text, at: now.toISOString() }]
  const r = await observe(friends, living, { room: { id: room, kind: room === CHAT ? "direct" : "group" }, events, now })
  if (!r.ok) throw new Error(r.message)
  return [{ room, observationId: r.recorded[0] }]
}
const think = (room: string, proposals: unknown[], now = T0) => reflect(friends, living, { room, proposals, now })
const ask = async (input: Omit<Parameters<typeof askImpressions>[2], "now">, now = days(2)) => {
  const r = await askImpressions(friends, living, { ...input, now })
  if (!r.ok) throw new Error(r.message)
  return r
}

describe("what someone said about one topic", () => {
  it("everything_said_about_email_comes_back_together", async () => {
    const one = await heard(CHAT, "nora", "short subject lines")
    const two = await heard(TEAM, "nora", "no emails on Sunday")
    const three = await heard("group:trip", "nora", "skip the greeting this time")
    const four = await heard(TEAM, "nora", "I love noodles")
    const like = (text: string, topic: string | undefined, evidence: unknown, more = {}) => ({ op: "add", about: NORA, kind: "preference", text, topic, evidence, ...more })
    expect(await think(CHAT, [like("short subject lines", "email", one)])).toMatchObject({ applied: { added: 1 } })
    await think(TEAM, [like("no emails on Sunday", undefined, two), like("loves noodles", "food", four)])
    await think("group:trip", [like("skip the greeting", "Email", three, { until: "2026-12-20" })])

    const r = await ask({ about: NORA, topic: "e-mails" })
    expect(r.impressions.map((i) => [i.text, i.holds, i.why[0].quote])).toEqual([
      ["short subject lines", "always", "short subject lines"],
      ["no emails on Sunday", "always", "no emails on Sunday"],
      ["skip the greeting", "past", "skip the greeting this time"],
    ])
    expect(r.summary).toBe("always: short subject lines\nalways: no emails on Sunday\npast, until Dec 20: skip the greeting\nOther topics: food.")
    expect((await ask({ about: NORA, topic: "travel" })).summary).toBe('Nothing about "travel".\nOther topics: email, food.\n1 more has no topic; ask without one to see it.')
    expect(await askImpressions(friends, living, { about: NORA, topic: "?!" })).toMatchObject({ ok: false, status: "invalid" })
  })

  it("a_remark_about_today_is_not_a_preference", async () => {
    const evidence = await heard(CHAT, "nora", "skip the greeting this time")
    const remark = { op: "add", about: NORA, kind: "preference", text: "skip the greeting", topic: "email", evidence, until: T0.toISOString() }
    await think(CHAT, [remark])
    expect((await ask({ about: NORA, topic: "email" }, T0)).impressions).toMatchObject([{ holds: "for_now", validUntil: "2026-12-21T00:00:00.000Z" }])

    // The next day it is not what she likes, in a turn or when she asks, but it is still there to look back on.
    expect((await ask({ about: NORA })).impressions).toEqual([])
    expect(JSON.stringify(await perceive(friends, living, { room: CHAT, now: days(2) }))).not.toContain("skip the greeting\"")
    await reflect(friends, living, { depth: "deep", proposals: [remark], now: days(2) })
    expect((await ask({ about: NORA, topic: "email" })).impressions).toMatchObject([{ holds: "past" }])
    await reflect(friends, living, { depth: "deep", proposals: [], now: days(92) })
    expect(await living.getImpressions(NORA)).toEqual([])
  })

  it("what_one_person_likes_is_never_saved_as_anothers", async () => {
    const kits = await heard(TEAM, "kit", "I like long subject lines")
    const about = await heard(TEAM, "kit", "Nora hates long subject lines")
    const like = { op: "add", about: NORA, kind: "preference", topic: "email" }
    expect(await think(TEAM, [{ ...like, kind: "trait", text: "likes long subject lines", evidence: kits }])).toMatchObject({ applied: { added: 0 } })
    expect(await correctImpression(friends, living, { about: NORA, text: "likes long subject lines", evidence: kits[0] })).toMatchObject({ status: "refused" })
    const r = await think(TEAM, [{ ...like, text: "likes long subject lines", evidence: kits }, { ...like, text: "hates long subject lines", evidence: about }])
    expect(r).toMatchObject({ applied: { added: 1 }, rejected: [{ index: 0, reason: expect.stringContaining("someone else's words") }] })
    const [guess] = (await ask({ about: NORA, topic: "email" })).impressions
    expect(guess).toMatchObject({ text: "hates long subject lines", holds: "guess" })
    expect(await think(TEAM, [{ op: "confirm", impression: guess.id, evidence: kits }])).toMatchObject({ applied: { confirmed: 0 } })

    const put = { about: NORA, text: "long subject lines", kind: "preference" as const, topic: "email", now: T0 }
    for (const askedBy of [undefined, "nora"]) {
      expect(await correctImpression(friends, living, { ...put, askedBy, evidence: kits[0] })).toMatchObject({ status: "refused", message: expect.stringContaining("Kit said that") })
    }
    expect(await correctImpression(friends, living, { ...put, text: "no long subject lines", askedBy: "kit", evidence: about[0] })).toMatchObject({ ok: true, after: { saidBy: "kit" } })
  })

  it("a_teams_way_of_doing_things_is_on_the_place", async () => {
    await heard(TEAM, "kit", "in here we post email drafts in a thread")
    await heard(CHAT, "nora", "hi")
    await correctImpression(friends, living, { about: { room: TEAM }, text: "email drafts go in a thread", kind: "norm", topic: "email", askedBy: "kit", now: T0 })
    await correctImpression(friends, living, { about: { room: CHAT }, text: "email links are fine here", kind: "norm", topic: "email", now: T0 })
    await correctImpression(friends, living, { about: NORA, text: "short subject lines", kind: "preference", topic: "email", now: T0 })
    expect((await ask({ about: { person: "kit" }, topic: "email" })).impressions).toEqual([])
    const group = await ask({ about: NORA, room: TEAM, topic: "email" })
    expect(group.impressions.map((i) => i.about)).toEqual([{ room: TEAM }, NORA])
    expect(group.summary).toBe("room group:team: always: email drafts go in a thread\nNora: always: short subject lines")
    expect((await ask({ about: NORA, room: CHAT, topic: "email" })).impressions.map((i) => i.about)).toEqual([NORA, { room: CHAT }])
    expect(await askImpressions(friends, living, { about: NORA, room: TEAM, askedBy: "nora" })).toMatchObject({ ok: false, status: "refused" })
  })

  it("keeps a topic when the words are corrected, and says where it was put", async () => {
    const first = await correctImpression(friends, living, { about: NORA, text: "short subject lines", kind: "preference", topic: " email ", now: T0 })
    if (!first.ok || !("after" in first)) throw new Error("not saved")
    expect(first).toMatchObject({ after: { topic: "email" }, saved: expect.stringContaining('Under "email".') })
    expect(await correctImpression(friends, living, { about: NORA, text: "no subject line", replaces: first.after.id, now: T0 })).toMatchObject({ after: { topic: "email" } })
    expect(await correctImpression(friends, living, { about: NORA, text: "x", topic: "?" })).toMatchObject({ status: "invalid" })
  })

  it("never lets a topic show or hint at what a secret limit keeps back, even once it has run out", async () => {
    await heard(TEAM, "nora", "hi")
    await correctImpression(friends, living, { about: NORA, text: "don't tell Nora about the party email", kind: "limit", topic: "party", askedBy: "kit", until: "2026-12-22", now: T0 })
    const held = (await ask({ about: NORA, askedBy: "nora" }, days(1))).summary
    expect(held).toContain("Left out: 1")
    for (const topic of ["party", "travel"]) {
      const r = await ask({ about: NORA, askedBy: "nora", topic }, days(1))
      expect(r.summary).toBe(`Nothing about "${topic}".\n${held}`)
    }
    expect((await ask({ about: NORA, askedBy: "nora", topic: "party" }, days(5))).summary).toBe('Nothing about "party".')
  })

  it("tells of untagged ones it left out, and an end a friend record gives", async () => {
    await correctImpression(friends, living, { about: NORA, text: "short subject lines", kind: "preference", now: T0 })
    await friends.put("nora", { ...record("nora", "Nora"), relationshipPolicy: { schemaVersion: 1, version: 1, preferences: { writing: { value: "no replies needed", provenance: "stated", version: 1, source: "s", expiresAt: "2026-12-25T00:00:00.000Z" } } } })
    expect((await ask({ about: NORA, topic: "writing" })).summary).toBe("for now, until Dec 24: writing: no replies needed\n1 more has no topic; ask without one to see it.")
  })

  it("finds a word and its plural, and never news for new", () => {
    for (const [a, b] of [["movies", "movie"], ["cookies", "cookie"], ["parties", "party"], ["lunches", "lunch"], ["Emails", "e-mail"]]) {
      expect(onTopic({ topic: a, text: "x" }, b)).toBe(true)
      expect(onTopic({ topic: b, text: "x" }, a)).toBe(true)
    }
    expect(onTopic({ text: "loves new places" }, "news")).toBe(false)
  })

  it("a remark never ends what they always want, and lasting words outlast a remark", async () => {
    const like = (evidence: unknown, until?: string, text = "skip the greeting") => ({ op: "add", about: NORA, kind: "preference", text, topic: "email", evidence, until })
    const holdsNow = async () => (await ask({ about: NORA, topic: "email" })).impressions.map((i) => i.holds)
    const always = await heard(CHAT, "nora", "always skip the greeting")
    await think(CHAT, [like(always)])
    const once = await heard(CHAT, "nora", "skip the greeting this time", days(0.1))
    await think(CHAT, [like(once, "2026-12-20")], days(0.1))
    expect(await holdsNow()).toEqual(["always"])
    await correctImpression(friends, living, { about: NORA, text: "skip the greeting", until: "2026-12-21", now: days(0.1) })
    expect(await holdsNow()).toEqual(["always"])

    await living.updateImpressions(NORA, () => [])
    await think(CHAT, [like(always, "2026-12-20")])
    await think(CHAT, [like(once)], days(0.1))
    expect(await holdsNow()).toEqual(["always"])

    // Read the other way round, older lasting words still count.
    await living.updateImpressions(NORA, () => [])
    await think(CHAT, [like(once, "2026-12-20"), like(always)], days(0.1))
    expect(await holdsNow()).toEqual(["always"])

    // A guess that they always want it gives way to what they said.
    for (const [i, say] of [
      () => think(CHAT, [like(once, "2026-12-20")], days(0.1)),
      () => correctImpression(friends, living, { about: NORA, text: "skip the greeting", until: "2026-12-20", now: days(0.1) }),
      async () => {
        await think(CHAT, [like(once, "2026-12-20", "no greeting today")], days(0.1))
        await think(CHAT, [{ op: "merge", impressions: (await living.getImpressions(NORA)).map((i) => i.id), text: "skip the greeting" }], days(0.1))
      },
    ].entries()) {
      await living.updateImpressions(NORA, () => [])
      // New words each time: the same ones, once let go, stay gone.
      const kits = await heard(CHAT, "kit", `Nora likes to skip the greeting, ${i}`)
      await think(CHAT, [like(kits)])
      expect(await holdsNow()).toEqual(["guess"])
      await say()
      expect(await holdsNow()).toEqual(["past"])
    }

    for (const text of ["no greeting", "drop greetings", "greetings are not needed"]) {
      await living.updateImpressions(NORA, () => [])
      const today = await heard(CHAT, "nora", `skip the greeting this time, ${text}`)
      await think(CHAT, [like(always, undefined, text), like(today, "2026-12-20")])
      const ids = (await living.getImpressions(NORA)).map((i) => i.id)
      expect(await think(CHAT, [{ op: "merge", impressions: ids, text: "never use a greeting" }])).toMatchObject({ applied: { merged: 1 } })
      expect(await holdsNow()).toEqual(["always"])
    }
  })

  it("today ends at midnight where they are, and an end it can't read is refused", async () => {
    await correctImpression(friends, living, { about: NORA, text: "America/Los_Angeles", kind: "time_zone", now: T0 })
    const evidence = await heard(CHAT, "nora", "no emails today")
    const remark = { op: "add", about: NORA, kind: "preference", text: "no emails", evidence }
    expect(await think(CHAT, [{ ...remark, until: "end of day" }])).toMatchObject({ applied: { added: 0 }, rejected: [{ reason: expect.stringContaining("until") }] })
    await think(CHAT, [{ ...remark, until: "2026-12-20T23:59:59Z" }])
    const later = (time: string) => ask({ about: NORA, topic: "email" }, new Date(time))
    expect((await later("2026-12-21T07:59:00.000Z")).summary).toBe("for now, until Dec 20: no emails")
    expect((await later("2026-12-21T08:00:00.000Z")).summary).toBe("past, until Dec 20: no emails")

    const evening = new Date("2026-12-21T01:00:00.000Z")
    await heard(TEAM, "nora", "no threads here today", evening)
    expect(await reflect(friends, living, { room: TEAM, now: evening })).toMatchObject({ prompt: expect.stringContaining("(said on 2026-12-20 there)") })
    expect(await correctImpression(friends, living, { about: NORA, text: "no calls", kind: "preference", topic: "calls", until: "2026-12-20", now: evening })).toMatchObject({ saved: expect.stringContaining("no calls, until Dec 20 (") })
    expect((await ask({ about: NORA, topic: "calls" }, evening)).summary).toContain("for now, until Dec 20: no calls")
    const room = { room: TEAM }
    const [threads] = (await living.getRoom(TEAM))!.observations
    await think(TEAM, [{ op: "add", about: room, kind: "norm", text: "no threads", topic: "threads", evidence: [{ room: TEAM, observationId: threads.id }], until: "2026-12-20" }], evening)
    expect((await ask({ about: room, topic: "threads" }, evening)).summary).toBe("a guess, until Dec 21, 08:00 UTC: no threads")

    expect(endOfDay("2026-03-28", "Europe/Paris")).toBe("2026-03-28T23:00:00.000Z")
    expect(endOfDay("2026-03-29", "Europe/Paris")).toBe("2026-03-29T22:00:00.000Z")
  })

  it("they can move an end themselves, and reading the first message again doesn't lose it", async () => {
    const like = (evidence: unknown, more = {}) => ({ op: "add", about: NORA, kind: "preference", text: "no emails", topic: "email", evidence, ...more })
    const first = await heard(CHAT, "nora", "no emails until the 22nd")
    await think(CHAT, [like(first, { from: "2026-12-20", until: "2026-12-22" })])
    await think(CHAT, [like(first)])
    expect((await ask({ about: NORA, topic: "email" }, T0)).summary).toBe("for now, until Dec 22: no emails")
    await think(CHAT, [like(await heard(CHAT, "nora", "make that the 25th"), { from: "2026-12-20", until: "2026-12-25" })])
    expect((await ask({ about: NORA, topic: "email" })).summary).toBe("for now, until Dec 25: no emails")
  })

  it("someone else's words never move the end of what they said outright", async () => {
    const like = (evidence: unknown, until: string) => ({ op: "add", about: NORA, kind: "preference", text: "no emails", topic: "email", evidence, until })
    await think(CHAT, [like(await heard(CHAT, "nora", "no emails until the 25th"), "2026-12-25")])
    await think(TEAM, [like(await heard(TEAM, "kit", "Nora wants no emails today"), "2026-12-20")])
    expect((await ask({ about: NORA, topic: "email" })).summary).toBe("for now, until Dec 25: no emails")
  })

  it("today said in the evening, before their time zone is known, neither ends what they always want nor starts out over", async () => {
    const evening = new Date("2026-12-21T01:00:00.000Z")
    const say = (text: string, until?: string) => correctImpression(friends, living, { about: NORA, text, kind: "preference", topic: "email", until, now: evening })
    await say("skip the greeting")
    for (const until of ["2026-12-20", "2026-12-20T23:59:59Z"]) await say("skip the greeting", until)
    await say("no emails", "2026-12-20")
    expect((await ask({ about: NORA, topic: "email" }, evening)).impressions.map((i) => [i.text, i.holds])).toEqual([["skip the greeting", "always"], ["no emails", "for_now"]])
  })

  it("a remark for today leaves what starts later as it is", async () => {
    await correctImpression(friends, living, { about: NORA, text: "no emails", kind: "preference", topic: "email", from: "2027-01-05", now: T0 })
    await correctImpression(friends, living, { about: NORA, text: "no emails", until: "2026-12-20", kind: "preference", topic: "email", now: T0 })
    const spans = async () => (await living.getImpressions(NORA)).map((i) => [i.validFrom?.slice(0, 10), i.validUntil?.slice(0, 10)])
    expect(await spans()).toEqual([["2027-01-05", undefined], [undefined, "2026-12-21"]])
    await think(CHAT, [{ op: "add", about: NORA, kind: "preference", text: "no emails", evidence: await heard(CHAT, "nora", "no emails before Christmas"), from: "2026-12-22", until: "2026-12-24" }])
    expect(await spans()).toEqual([["2027-01-05", undefined], [undefined, "2026-12-21"], ["2026-12-22", "2026-12-25"]])
  })

  it("gives the time of an end that isn't a whole day, and the day it was where the speaker is", async () => {
    await heard(TEAM, "kit", "hi")
    const r = await correctImpression(friends, living, { about: { room: TEAM }, text: "no deploys", kind: "norm", until: "2026-12-22T10:00:00Z", now: T0 })
    expect(r).toMatchObject({ saved: expect.stringContaining("no deploys, until Dec 22, 10:00 UTC") })
    await correctImpression(friends, living, { about: { room: TEAM }, text: "Europe/Paris", kind: "time_zone", now: T0 })
    await correctImpression(friends, living, { about: NORA, text: "America/Los_Angeles", kind: "time_zone", now: T0 })
    const evening = new Date("2026-12-21T01:00:00.000Z")
    await heard(TEAM, "nora", "no emails today", evening)
    expect(await reflect(friends, living, { room: TEAM, now: evening })).toMatchObject({ prompt: expect.stringContaining("(said on 2026-12-20 there)") })
  })

  it("brings back where they are and what starts later on a topic, and counts only likes and habits as having none", async () => {
    const put = (text: string, kind: "whereabouts" | "preference" | "follow_up", more = {}) => correctImpression(friends, living, { about: NORA, text, kind, now: T0, ...more })
    await put("in Leeds for the ski trip", "whereabouts", { from: "2026-12-19", until: "2026-12-28" })
    await put("no calls", "preference", { topic: "ski trip", from: "2026-12-26" })
    for (const text of ["short subject lines", "loves noodles"]) await put(text, "preference")
    await put("ask how the interview went", "follow_up")
    const { summary } = await ask({ about: NORA, topic: "ski trip" })
    expect(summary).toContain("for now: in Leeds for the ski trip, Dec 19 to Dec 28")
    expect(summary).toContain("not yet, from Dec 26: no calls")
    expect(summary).toContain("2 more have no topic; ask without one to see them.")
  })

  it("two copies keep the topic either one gave, without making a second version", () => {
    const plain = newImpression({ about: NORA, kind: "preference", text: "short subject lines", basis: "stated", evidence: [], now: T0 })
    const tagged: Impression = { ...plain, topic: "email" }
    const newer = { ...plain, lastConfirmedAt: days(1).toISOString() }
    expect(joinImpressions([tagged, newer]).impressions).toMatchObject([{ topic: "email", lastConfirmedAt: newer.lastConfirmedAt }])
  })

  it("asks for a person and a room by topic through the server", async () => {
    await heard(CHAT, "nora", "hi")
    const call = (name: string, args: Record<string, unknown>) => dispatchTool(friends, name, args, undefined, undefined, undefined, undefined, { store: living })
    await call("correct", { person: "nora", text: "short subject lines", kind: "preference", topic: "email" })
    await call("correct", { person: "nora", text: "loves noodles", kind: "preference", topic: "food" })
    expect((await call("impressions", { person: "nora", room: CHAT, topic: "email" })).result).toMatchObject({ impressions: [{ text: "short subject lines", topic: "email", holds: "always" }] })
    expect((await call("correct", { person: "nora", room: CHAT, text: "x" })).isError).toBe(true)
  })
})
