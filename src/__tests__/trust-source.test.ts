// Who set a trust level, when and how: the owner, or a default nobody chose (issue #1142).
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  FileFriendStore,
  FileGrantStore,
  FriendResolver,
  connectAgents,
  describeTrustContext,
  linkExternalId,
  observe,
  openFileBundle,
  perceive,
  prepareProfileShare,
  setFriendTrust,
  upsertAgentPeer,
  upsertGroupContextParticipants,
} from "../index"
import { dispatchTool } from "../mcp/dispatch"
import type { FriendRecord, TrustExplanation, TrustSource } from "../index"

const NOW = "2026-01-01T00:00:00.000Z"
const GROUP = "group:any;+;climbing"
const WORDS = "she's fine, we climb together"

let dir: string
let store: FileFriendStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trust-source-"))
  store = new FileFriendStore(join(dir, "friends"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function person(id: string, overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id, name: id, role: "stranger", trustLevel: "stranger",
    externalIds: [{ provider: "imessage-handle", externalId: `${id}@example.com`, linkedAt: NOW }],
    tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: NOW, updatedAt: NOW, schemaVersion: 1,
    ...overrides,
  }
}
const add = (id: string, overrides: Partial<FriendRecord> = {}) => store.put(id, person(id, overrides))
const meetInGroup = (id: string, groupExternalId = GROUP) =>
  upsertGroupContextParticipants({ store, groupExternalId, now: () => NOW, participants: [{ provider: "imessage-handle", externalId: `${id}@example.com`, displayName: id }] })
const call = (name: string, args: Record<string, unknown>) => dispatchTool(store, name, args)
const explain = async (friendId: string) => (await call("describe_trust", { friendId, channel: "cli" })).result as TrustExplanation
const source = (how: TrustSource["how"], level: TrustSource["level"]): TrustSource => ({ how, level, at: NOW })

describe("who set a trust level", () => {
  it("a level set by the owner says so", async () => {
    await add("ana")
    await call("set_trust", { friendId: "ana", trustLevel: "acquaintance", ownerSaid: ` ${WORDS} ` })
    const told = await explain("ana")
    expect(told).toMatchObject({ level: "acquaintance", basis: "direct", chosen: "yes", setBy: { how: "owner", words: WORDS } })
    expect(told.setBy?.at).toBe((await store.get("ana"))?.updatedAt)
    expect(told.why).toContain("Your owner set this level")
    expect(told.why).toContain(WORDS)
    expect(told.why).toContain("never show them to this person")
  })

  it("a level that came from a shared group says nobody chose it", async () => {
    await add("bo")
    await meetInGroup("bo")
    await meetInGroup("cy")
    const cy = (await store.findByExternalId("imessage-handle", "cy@example.com"))!
    for (const id of ["bo", cy.id]) {
      const told = await explain(id)
      expect(told).toMatchObject({ level: "acquaintance", basis: "shared_group", chosen: "no", relatedGroupId: GROUP, setBy: { how: "shared_group", from: GROUP, at: NOW } })
      expect(told.why).toContain("Nobody chose this level")
    }
  })

  it("an old record says it does not know", async () => {
    await add("old", { trustLevel: "acquaintance", externalIds: [{ provider: "imessage-handle", externalId: GROUP, linkedAt: NOW }] })
    await add("older", { trustLevel: "friend" })
    for (const id of ["old", "older"]) {
      const told = await explain(id)
      expect(told).toMatchObject({ basis: "unknown", chosen: "unknown" })
      expect(told.setBy).toBeUndefined()
      expect(told.why).toContain("does not say who set this level")
    }
    expect((await explain("old")).relatedGroupId).toBe(GROUP)
  })

  it("a shared group never changes a level somebody chose", async () => {
    for (const level of ["friend", "stranger"] as const) {
      await add(level)
      await call("set_trust", { friendId: level, trustLevel: level, ownerSaid: WORDS })
      await meetInGroup(level, `${GROUP}-new`)
      expect(await explain(level)).toMatchObject({ level, chosen: "yes", setBy: { how: "owner", words: WORDS } })
    }
  })

  it("a shared group never overwrites a level chosen while it was working", async () => {
    await add("ana")
    const find = store.findByExternalId.bind(store)
    let chosen = false
    store.findByExternalId = async (...args) => {
      const found = await find(...args)
      if (!chosen) {
        chosen = true
        await call("set_trust", { friendId: "ana", trustLevel: "friend", ownerSaid: WORDS })
      }
      return found
    }
    expect(await meetInGroup("ana")).toMatchObject([{ trustLevel: "friend", addedGroupExternalId: true }])
    expect(await store.get("ana")).toMatchObject({ trustLevel: "friend", trustSource: { how: "owner", words: WORDS } })
  })

  it("family and friend are explained differently", () => {
    const tells = (["family", "friend", "acquaintance", "stranger"] as const).map((trustLevel) => describeTrustContext({ friend: person("x", { trustLevel }), channel: "cli" }).tells)
    expect(tells[0]).toMatch(/more or less anything/)
    expect(tells[1]).toMatch(/fine with this person having.*ask/)
    expect(tells[2]).toMatch(/nothing from elsewhere unless your owner has said yes to that very thing/)
    expect(tells[3]).toBe("Tell them nothing.")
  })

  it("explains every other way a level is set", () => {
    const why = (trustSource: TrustSource) => describeTrustContext({ friend: person("x", { trustLevel: trustSource.level, trustSource }), channel: "cli" })
    expect(why(source("owner", "friend")).why).toContain("words were not recorded")
    expect(why(source("direct", "friend"))).toMatchObject({ chosen: "yes", basis: "direct" })
    expect(why(source("shared_group", "acquaintance")).relatedGroupId).toBeUndefined()
    expect(why(source("vouched", "friend"))).toMatchObject({ chosen: "no", basis: "vouched" })
    expect(why(source("account_roster", "family"))).toMatchObject({ chosen: "no", basis: "same_account" })
    for (const how of ["first_contact", "machine_owner", "own_agent"] as const) expect(why(source(how, "family"))).toMatchObject({ chosen: "no", basis: "default" })
  })

  it("says so when a changed DID reset the level", () => {
    const told = describeTrustContext({ friend: person("x", { trustReset: { at: NOW, reason: "did_changed", previousTrust: "family" } }), channel: "cli" })
    expect(told.chosen).toBe("no")
    expect(told.why).toContain("identity key (DID) changed")
  })
})

describe("perceive", () => {
  it("marks a level nobody chose, so the agent sees it when they ask for something", async () => {
    const { store: friends, living } = openFileBundle(join(dir, "friends"))
    await upsertGroupContextParticipants({ store: friends, groupExternalId: GROUP, participants: [{ provider: "imessage-handle", externalId: "bo@example.com", displayName: "Bo" }] })
    await friends.put("ana", person("ana", { trustLevel: "acquaintance", trustSource: source("owner", "acquaintance") }))
    const room = GROUP
    for (const who of ["bo", "ana"]) await observe(friends, living, { room: { id: room, kind: "group" }, events: [{ type: "message", from: `imessage-handle:${who}@example.com`, text: "what did he say?" }] })
    const seen = await perceive(friends, living, { room, self: "Me" })
    expect(seen.ok && seen.text).toContain("Bo (acquaintance by default, nobody chose it)")
    expect(seen.ok && seen.text).toContain("ana (acquaintance)")
    expect(seen.ok && seen.members.map((m) => [m.name, m.trustByDefault])).toEqual(expect.arrayContaining([["Bo", true], ["ana", undefined]]))
  })
})

describe("keeping the source true to the level", () => {
  it("drops a source whose level the record no longer has, and one that is not well formed", async () => {
    await add("moved", { trustLevel: "friend", trustSource: source("owner", "acquaintance") })
    expect((await explain("moved")).chosen).toBe("unknown")
    for (const bad of ["owner", null, [], { ...source("owner", "stranger"), how: "guess" }, { how: "owner", level: "stranger" }, { ...source("owner", "stranger"), level: "best" }]) {
      await add("bad", { trustSource: bad as unknown as TrustSource })
      expect((await new FileFriendStore(join(dir, "friends")).get("bad"))?.trustSource).toBeUndefined()
    }
    const full: TrustSource = { ...source("owner", "stranger"), by: "agent:stdio", words: WORDS, from: "sam" }
    await add("full", { trustSource: full })
    expect((await new FileFriendStore(join(dir, "friends")).get("full"))?.trustSource).toEqual(full)
  })

  it("keeps the owner's words when the same level is set again without any", async () => {
    await add("ana")
    await call("set_trust", { friendId: "ana", trustLevel: "friend", ownerSaid: WORDS })
    await call("set_trust", { friendId: "ana", trustLevel: "friend", ownerSaid: "  " })
    expect((await explain("ana")).setBy?.words).toBe(WORDS)
    await call("set_trust", { friendId: "ana", trustLevel: "friend", ownerSaid: "still fine" })
    expect((await explain("ana")).setBy?.words).toBe("still fine")
    await call("set_trust", { friendId: "ana", trustLevel: "acquaintance" })
    expect((await explain("ana")).setBy).toMatchObject({ how: "direct", level: "acquaintance" })
    expect((await explain("ana")).setBy?.words).toBeUndefined()
  })

  it("counts a default level as chosen once somebody sets it", async () => {
    await add("bo")
    await meetInGroup("bo")
    await setFriendTrust(store, "bo", "acquaintance")
    expect((await explain("bo")).chosen).toBe("yes")
  })

  it("takes somebody's word only for a person with no level", async () => {
    await add("new")
    const vouched = await call("set_trust", { friendId: "new", trustLevel: "acquaintance", vouchedBy: "Sam" })
    expect(vouched.isError).toBe(false)
    expect(await explain("new")).toMatchObject({ basis: "vouched", chosen: "no", setBy: { how: "vouched", from: "Sam" } })
    await add("chosen")
    await call("set_trust", { friendId: "chosen", trustLevel: "stranger" })
    await add("old", { trustLevel: "friend" })
    await add("reset", { trustReset: { at: NOW, reason: "did_changed", previousTrust: "family" } })
    for (const friendId of ["new", "chosen", "old", "reset"]) {
      const before = await store.get(friendId)
      expect(await call("set_trust", { friendId, trustLevel: "family", vouchedBy: "Sam" })).toMatchObject({ isError: true, result: { status: "conflict_requires_operator" } })
      expect(await store.get(friendId)).toEqual(before)
    }
    await call("set_trust", { friendId: "old", trustLevel: "friend", vouchedBy: "Sam", ownerSaid: WORDS })
    expect((await explain("old")).setBy?.how).toBe("owner")
  })

  it("records how a first contact got its level, and leaves a stranger's empty", async () => {
    const meet = async (externalId: string) => (await new FriendResolver(store, { provider: "telegram-user", externalId, displayName: externalId, channel: "cli" }).resolve()).friend
    expect((await meet("1")).trustSource).toMatchObject({ how: "first_contact", level: "family" })
    const second = await meet("2")
    expect(second.trustSource).toBeUndefined()
    expect((await explain(second.id)).chosen).toBe("unknown")
  })

  it("follows a peer through onboarding and a changed DID", async () => {
    const onboard = async (args: Record<string, unknown>) => (await call("onboard_agent", { name: "Peer", agentId: "peer", ...args })).result as FriendRecord
    expect((await onboard({})).trustSource).toBeUndefined()
    expect((await onboard({ trustLevel: "friend", ownerSaid: WORDS, a2a: { did: "did:key:a" } })).trustSource).toMatchObject({ how: "owner", words: WORDS })
    const named = await onboard({ trustLevel: "friend", ownerSaid: WORDS })
    expect(named.trustSource).toMatchObject({ how: "owner", words: WORDS, level: "friend" })
    expect((await onboard({})).trustSource).toEqual(named.trustSource)
    const changed = await onboard({ trustLevel: "friend", a2a: { did: "did:key:b" } })
    expect(changed).toMatchObject({ trustLevel: "stranger" })
    expect(changed.trustSource).toBeUndefined()
    expect((await onboard({ trustLevel: "friend" })).trustSource).toBeUndefined()
  })

  it("connecting without a level never changes one a peer already has", async () => {
    const connect = async (args: Record<string, unknown>) => ((await call("connect_to", { agentId: "peer", ...args })).result as { record: FriendRecord }).record
    expect(await connect({})).toMatchObject({ trustLevel: "stranger" })
    expect(await connect({ trustLevel: "friend" })).toMatchObject({ trustLevel: "friend", trustSource: { how: "direct" } })
    expect(await connect({})).toMatchObject({ trustLevel: "friend", trustSource: { how: "direct" } })
    const confirmed = await connect({ trustLevel: "family", operatorConfirmed: true })
    expect(confirmed).toMatchObject({ trustLevel: "family", trustSource: { how: "owner" } })
    expect((await connect({ trustLevel: "family", operatorConfirmed: true })).trustSource).toEqual(confirmed.trustSource)

    const link = async (agentId: string) => {
      const linked = await connectAgents(store, { peer: { agentId }, senseType: "local" }, { actor: "owner", originSense: "cli" })
      return linked.ok ? linked.record : undefined
    }
    expect(await link("mine")).toMatchObject({ trustLevel: "family", trustSource: { how: "own_agent" } })
    await upsertAgentPeer(store, { name: "Kept", agentId: "kept", trustLevel: "stranger" })
    expect(await link("kept")).toMatchObject({ trustLevel: "stranger", trustSource: { how: "direct" } })
  })

  it("merging two records keeps the choice either one holds", async () => {
    await add("target")
    await add("orphan", { trustSource: source("owner", "stranger") })
    const merged = await linkExternalId(store, "target", { provider: "imessage-handle", externalId: "orphan@example.com" })
    expect(merged.record?.trustSource).toEqual(source("owner", "stranger"))
  })

  it("never puts the owner's words in what another agent is sent", async () => {
    await add("ana")
    await call("set_trust", { friendId: "ana", trustLevel: "friend", ownerSaid: WORDS })
    const shared = await prepareProfileShare(store, new FileGrantStore(join(dir, "_grants")), { friendId: "ana", toAgentId: "peer", selfAgentId: "me", scope: "notes:all" }, { name: "all", consents: () => true })
    expect(shared.ok).toBe(true)
    expect(JSON.stringify(shared)).not.toContain(WORDS)
  })
})
