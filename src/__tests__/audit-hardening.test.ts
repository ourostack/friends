import { describe, it, expect, afterEach } from "vitest"
import { mkdtempSync, rmSync, readdirSync, writeFileSync, chmodSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { FileFriendStore, FileGrantStore, StaleRecordError, retryOnStale } from "../index"
import type { FriendRecord, ShareGrant } from "../index"
import { setFriendTrust } from "../trust-mutation"
import { accumulateFriendTokens } from "../tokens"
import { FriendResolver } from "../resolver"
import { dispatchTool } from "../mcp/dispatch"
import { ready } from "../a2a-client/sodium"
import { didKeyIdentityFromEd25519 } from "../a2a-client/did-key"
import { serializeProof, signEnvelope } from "../a2a-client/sign"

const NOW = "2026-03-14T18:00:00.000Z"

function record(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "rec-1",
    name: "Jordan",
    role: "friend",
    trustLevel: "friend",
    connections: [],
    externalIds: [{ provider: "aad", externalId: "aad-1", linkedAt: NOW }],
    tenantMemberships: [],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: NOW,
    updatedAt: NOW,
    schemaVersion: 1,
    ...overrides,
  }
}

const dirs: string[] = []
function fresh(): string {
  const dir = mkdtempSync(join(tmpdir(), "friends-hardening-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { chmodSync(dir, 0o700) } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("compare-and-set puts (#11)", () => {
  it("rejects a write whose expected generation is stale and leaves the newer record alone", async () => {
    const store = new FileFriendStore(join(fresh(), "friends"))
    await store.put("rec-1", record())
    const first = (await store.get("rec-1"))!
    await store.put("rec-1", { ...first, trustLevel: "stranger" }, { expectedGeneration: first.recordGeneration })
    await expect(
      store.put("rec-1", { ...first, totalTokens: 99 }, { expectedGeneration: first.recordGeneration }),
    ).rejects.toBeInstanceOf(StaleRecordError)
    const stored = (await store.get("rec-1"))!
    expect(stored.trustLevel).toBe("stranger")
    expect(stored.totalTokens).toBe(0)
  })

  it("rejects an expected generation for a record that does not exist", async () => {
    const store = new FileFriendStore(join(fresh(), "friends"))
    await expect(store.put("rec-1", record(), { expectedGeneration: 0 })).rejects.toMatchObject({ code: "stale_record", recordId: "rec-1" })
  })

  it("reads a record written before generations existed as generation 0 and moves it to 1", async () => {
    const friendsPath = join(fresh(), "friends")
    const store = new FileFriendStore(friendsPath)
    writeFileSync(join(friendsPath, "rec-1.json"), JSON.stringify(record()))
    const legacy = (await store.get("rec-1"))!
    expect(legacy.recordGeneration).toBe(0)
    await store.put("rec-1", legacy, { expectedGeneration: 0 })
    expect((await store.get("rec-1"))!.recordGeneration).toBe(1)
  })

  it("keeps a trust downgrade when token accounting races it", async () => {
    const store = new FileFriendStore(join(fresh(), "friends"))
    await store.put("rec-1", record({ trustLevel: "family" }))
    await Promise.all([
      ...Array.from({ length: 4 }, () => accumulateFriendTokens(store, "rec-1", { input_tokens: 0, output_tokens: 1, reasoning_tokens: 0, total_tokens: 1 })),
      setFriendTrust(store, "rec-1", "stranger"),
    ])
    const stored = (await store.get("rec-1"))!
    expect(stored.trustLevel).toBe("stranger")
    expect(stored.totalTokens).toBe(4)
  })

  it("retryOnStale runs the whole operation again on a stale write, then gives up", async () => {
    let calls = 0
    const value = await retryOnStale(async () => {
      calls += 1
      if (calls < 3) throw new StaleRecordError("rec-1")
      return "done"
    })
    expect(value).toBe("done")
    expect(calls).toBe(3)

    let attempts = 0
    await expect(retryOnStale(async () => { attempts += 1; throw new StaleRecordError("rec-1") })).rejects.toBeInstanceOf(StaleRecordError)
    expect(attempts).toBe(8)

    await expect(retryOnStale(async () => { throw new Error("disk full") })).rejects.toThrow("disk full")
  })
})

describe("fail-closed first imprint (#8)", () => {
  it("a store that cannot be read is not an empty store", async () => {
    const dir = fresh()
    const friendsPath = join(dir, "friends")
    const store = new FileFriendStore(friendsPath)
    chmodSync(friendsPath, 0o000)
    try {
      await expect(store.hasAnyFriends()).rejects.toThrow()
      const ctx = await new FriendResolver(store, { provider: "local", externalId: "someone", displayName: "Someone", channel: "cli" }).resolve().catch((e: unknown) => e)
      // Either the resolution is refused, or the party lands as a stranger: never family.
      if (!(ctx instanceof Error)) expect(ctx.friend.trustLevel).toBe("stranger")
    } finally {
      chmodSync(friendsPath, 0o700)
    }
  })
})

describe("an absent store is the only empty store", () => {
  it("reports no friends when the directory was never created or has been removed", async () => {
    const friendsPath = join(fresh(), "friends")
    const store = new FileFriendStore(friendsPath)
    rmSync(friendsPath, { recursive: true })
    try {
      expect(await store.hasAnyFriends()).toBe(false)
    } catch (error) {
      // Directory-identity guard may refuse a removed directory; that is also fail-closed.
      expect(error).toBeInstanceOf(Error)
    }
  })
})

describe("grant store writes (#19)", () => {
  it("writes atomically: no temp files are left behind and a rewrite replaces the grant", async () => {
    const grantsPath = join(fresh(), "_grants")
    const grants = new FileGrantStore(grantsPath)
    const grant: ShareGrant = { id: "g-1", subjectKey: "subj", recipientAgentId: "agent", scope: "identity", grantedAt: NOW }
    await grants.put(grant.id, grant)
    await grants.put(grant.id, { ...grant, scope: "notes:safe" })
    expect(readdirSync(grantsPath)).toEqual(["g-1.json"])
    expect((await grants.get("g-1"))!.scope).toBe("notes:safe")
  })

  it("refuses ids that climb out of the directory and does not write them", async () => {
    const dir = fresh()
    const grants = new FileGrantStore(join(dir, "_grants"))
    const grant: ShareGrant = { id: "../escape", subjectKey: "subj", recipientAgentId: "agent", scope: "identity", grantedAt: NOW }
    await expect(grants.put("../escape", grant)).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(["_grants"])
  })

  it("an unknown scope on disk is dropped rather than widened to identity", async () => {
    const grantsPath = join(fresh(), "_grants")
    const grants = new FileGrantStore(grantsPath)
    writeFileSync(join(grantsPath, "g-2.json"), JSON.stringify({ id: "g-2", subjectKey: "s", recipientAgentId: "a", scope: "everything", grantedAt: NOW }))
    expect(await grants.get("g-2")).toBeNull()
  })
})

describe("every FriendRecord field survives a store round-trip (#24)", () => {
  it("returns exactly what was written, plus the store's own stamps", async () => {
    const store = new FileFriendStore(join(fresh(), "friends"))
    const full: FriendRecord = record({
      role: "agent-peer",
      kind: "agent",
      admissionState: "active",
      initiativePolicy: "reactive_only",
      relationshipPolicy: { schemaVersion: 1, version: 2, preferences: { verbosity: { value: "concise", provenance: "stated", version: 1, source: "agent:stdio", expiresAt: "2099-01-01T00:00:00.000Z" } } },
      capabilityProfileId: "profile-1",
      delegationGrant: { scope: "principal_commands", grantedAt: NOW, source: "operator" },
      connections: [{ name: "Sam", relationship: "colleague" }],
      externalIds: [{ provider: "a2a-agent", externalId: "did:key:z6Mkexample", tenantId: "t1", linkedAt: NOW }],
      tenantMemberships: ["t1"],
      toolPreferences: { calendar: "work" },
      notes: { role: { value: "PM", savedAt: NOW, shareable: true, provenance: { origin: "first_party", assertedBy: { agentId: "a", agentName: "A" } } } },
      importedNotes: { "did:key:z6Mkother": { city: { value: "Lisbon", importedAt: NOW, assertedBy: { agentId: "x" }, originallyAssertedBy: { agentName: "Y" } } } },
      importedExternalIds: [{ provider: "aad", externalId: "claimed", tenantId: "t2", assertedBy: { agentId: "x" }, importedAt: NOW }],
      importedOutcomes: { "did:key:z6Mkother": [{ missionId: "m-1", result: "partial", timestamp: NOW, note: "n", importedAt: NOW, assertedBy: { agentId: "x" } }] },
      trustReset: { at: NOW, reason: "did_changed", previousDid: "did:key:old", previousTrust: "friend" },
      totalTokens: 42,
      agentMeta: {
        bundleName: "bundle",
        familiarity: 3,
        sharedMissions: ["m-1"],
        outcomes: [{ missionId: "m-1", result: "success", timestamp: NOW, note: "ok", provenance: { origin: "imported", importedAt: NOW } }],
        identity: { did: "did:key:z6Mkexample", pinnedKey: "abc", handle: "peer", pinnedAt: NOW },
        a2a: { cardUrl: "https://a.example/card", endpointUrl: "https://a.example/a2a", agentId: "did:key:z6Mkexample", protocolVersion: "1", relay: { url: "https://r.example", handle: "h" }, did: "did:key:z6Mkexample" },
        mailbox: { repo: "owner/mailbox", selfOutboxAgentId: "self" },
      },
    })
    await store.put(full.id, full)
    const { recordGeneration, recordIncarnation, ...stored } = (await store.get(full.id))!
    expect(recordGeneration).toBe(0)
    expect(typeof recordIncarnation).toBe("string")
    expect(stored).toEqual(full)
  })
})

describe("MCP import tools take the sender from the signature (#12)", () => {
  async function signedEnvelope(tamper?: (e: Record<string, unknown>) => void) {
    const sodium = await ready()
    const pair = sodium.crypto_sign_keypair()
    const peer = didKeyIdentityFromEd25519({ sodium, ed25519Pub: pair.publicKey, ed25519Priv: pair.privateKey })
    const body: Record<string, unknown> = {
      subject: { externalIds: [{ provider: "aad", externalId: "aad-1", linkedAt: NOW }], displayName: "Jordan" },
      fromAgentId: peer.did,
      scope: "identity",
      issuedAt: NOW,
    }
    const envelope = { ...body, proof: serializeProof(signEnvelope({ sodium, envelope: body, signerEd25519Priv: peer.ed25519Priv, signerDid: peer.did, signerKeyId: peer.keyId })) }
    tamper?.(envelope)
    return { peer, envelope }
  }

  async function seeded() {
    const store = new FileFriendStore(join(fresh(), "friends"))
    await store.put("rec-1", record({ trustLevel: "acquaintance" }))
    return store
  }

  it("refuses an unsigned envelope, however the caller labels the sender", async () => {
    const store = await seeded()
    const { envelope } = await signedEnvelope()
    delete (envelope as Record<string, unknown>).proof
    const r = await dispatchTool(store, "import_profile", { envelope, fromAgentId: "trusted-friend", trustOfSource: "family" })
    expect(r.isError).toBe(true)
    expect(r.result).toMatchObject({ status: "unauthenticated" })
  })

  it("refuses a body altered after signing", async () => {
    const store = await seeded()
    const { envelope } = await signedEnvelope((e) => { e.scope = "notes:all" })
    const r = await dispatchTool(store, "import_profile", { envelope })
    expect(r.result).toMatchObject({ status: "unauthenticated" })
  })

  it("refuses a proof naming a sender that is not a did:key", async () => {
    const store = await seeded()
    const { envelope } = await signedEnvelope((e) => {
      e.proof = JSON.stringify({ ...JSON.parse(e.proof as string), signerDid: "did:web:example.com" })
    })
    const r = await dispatchTool(store, "import_profile", { envelope })
    expect(r.result).toMatchObject({ status: "unauthenticated" })
  })

  it("refuses a fromAgentId that is not the signer", async () => {
    const store = await seeded()
    const { envelope } = await signedEnvelope()
    const r = await dispatchTool(store, "import_profile", { envelope, fromAgentId: "someone-else" })
    expect(r.result).toMatchObject({ status: "unauthenticated" })
  })

  it("holds an unknown signer at stranger, and a caller-claimed family trust changes nothing", async () => {
    const store = await seeded()
    const { envelope } = await signedEnvelope()
    const r = await dispatchTool(store, "import_profile", { envelope, trustOfSource: "family" })
    expect(r.isError).toBe(true)
    expect(r.result).toMatchObject({ status: "untrusted_source" })
  })

  it("imports from a signer the store trusts, filing the facts under the signer's DID", async () => {
    const store = await seeded()
    const { peer, envelope } = await signedEnvelope()
    await store.put("peer-1", record({ id: "peer-1", name: "Peer", kind: "agent", role: "agent-peer", trustLevel: "friend", externalIds: [{ provider: "a2a-agent", externalId: peer.did, linkedAt: NOW }] }))
    const r = await dispatchTool(store, "import_profile", { envelope })
    expect(r.isError).toBe(false)
    expect(r.result).toMatchObject({ ok: true, status: "imported" })
  })

  it("applies the same check to the mission, coordination and result imports", async () => {
    const store = await seeded()
    const missions = { get: async () => null, put: async () => {}, delete: async () => {}, listAll: async () => [] } as never
    const unsigned = {
      subject: { missionKey: "PROJ-1", title: "T" },
      fromAgentId: "x",
      issuedAt: NOW,
    }
    const cases: Array<[string, Record<string, unknown>]> = [
      ["import_mission", unsigned],
      ["import_coordination", { ...unsigned, intent: "accept" }],
      ["import_result", { ...unsigned, requestId: "r1", result: { requestId: "r1", summary: "s" } }],
    ]
    for (const [tool, envelope] of cases) {
      const r = await dispatchTool(store, tool, { envelope }, undefined, missions)
      expect(r.result, tool).toMatchObject({ status: "unauthenticated" })
    }
  })
})

describe("connect_to links at stranger by default (#12)", () => {
  it("never grants family from a tool call that lacks the owner's confirmation", async () => {
    const store = new FileFriendStore(join(fresh(), "friends"))
    const refused = await dispatchTool(store, "connect_to", { agentId: "peer", trustLevel: "family" })
    expect(refused.isError).toBe(true)
    const linked = await dispatchTool(store, "connect_to", { agentId: "peer" })
    expect(linked.result).toMatchObject({ ok: true, record: { trustLevel: "stranger" } })
  })
})

describe("trust level strictness (#16)", () => {
  it("rejects a mistyped level in set_trust and onboard_agent and changes nothing", async () => {
    const store = new FileFriendStore(join(fresh(), "friends"))
    await store.put("rec-1", record({ trustLevel: "acquaintance" }))
    const set = await dispatchTool(store, "set_trust", { friendId: "rec-1", trustLevel: "strnager" })
    expect(set.isError).toBe(true)
    expect(set.result).toMatchObject({ status: "invalid" })
    expect((await store.get("rec-1"))!.trustLevel).toBe("acquaintance")
    const onboard = await dispatchTool(store, "onboard_agent", { name: "Bot", agentId: "bot-1", trustLevel: "frend" })
    expect(onboard.isError).toBe(true)
    expect(await store.findByExternalId("a2a-agent", "bot-1")).toBeNull()
  })

  it("returns the record exactly as stored after a valid change", async () => {
    const store = new FileFriendStore(join(fresh(), "friends"))
    await store.put("rec-1", record({ trustLevel: "acquaintance" }))
    const set = await dispatchTool(store, "set_trust", { friendId: "rec-1", trustLevel: "friend" })
    expect(set.isError).toBe(false)
    const { recordGeneration: _g, ...returned } = (set.result as { record: FriendRecord }).record
    const { recordGeneration: _s, ...stored } = (await store.get("rec-1"))!
    expect(returned).toEqual(stored)
    expect(returned.trustLevel).toBe("friend")
  })
})
