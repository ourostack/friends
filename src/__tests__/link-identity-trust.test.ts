import { describe, it, expect, afterEach } from "vitest"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { linkExternalId, unlinkExternalId, FileFriendStore } from "../index"
import type { FriendStore, FriendRecord } from "../index"

const NOW = "2026-03-14T18:00:00.000Z"

class MemoryStore implements FriendStore {
  readonly records = new Map<string, FriendRecord>()
  failPutFor?: string
  failDeleteFor?: string
  failDeleteOnce?: string
  constructor(initial: FriendRecord[] = []) {
    for (const f of initial) this.records.set(f.id, f)
  }
  async get(id: string) {
    return this.records.get(id) ?? null
  }
  async put(id: string, record: FriendRecord) {
    if (id === this.failPutFor) throw new Error("disk full")
    this.records.set(id, record)
  }
  async delete(id: string) {
    if (id === this.failDeleteFor) throw new Error("disk gone")
    if (id === this.failDeleteOnce) {
      this.failDeleteOnce = undefined
      throw new Error("disk hiccup")
    }
    this.records.delete(id)
  }
  async listAll() {
    return Array.from(this.records.values())
  }
  async findByExternalId(provider: string, externalId: string) {
    for (const r of this.records.values()) {
      if (r.externalIds.some((e) => e.provider === provider && e.externalId === externalId)) return r
    }
    return null
  }
}

function person(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "p",
    name: "Person",
    role: "friend",
    trustLevel: "stranger",
    connections: [],
    externalIds: [],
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

const theoTelegram = { provider: "telegram-user" as const, externalId: "42", linkedAt: NOW }

function owner(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return person({ id: "theo", name: "Theo", trustLevel: "family", externalIds: [theoTelegram], ...overrides })
}

describe("linkExternalId never raises trust (audit finding 7)", () => {
  it("refuses with conflict_requires_operator when the owner record holds a capability profile, and changes nothing", async () => {
    const store = new MemoryStore([
      owner({ capabilityProfileId: "sanctuary-owner" }),
      person({ id: "mallory", name: "Mallory" }),
    ])
    const result = await linkExternalId(store, "mallory", { provider: "telegram-user", externalId: "42" })
    expect(result.ok).toBe(false)
    expect(result.status).toBe("conflict_requires_operator")
    expect(result.message).toContain("theo")
    expect(result.message).toContain("Theo")
    expect(result.message).toContain("mallory")
    expect(result.message).toContain("Mallory")
    expect(store.records.get("theo")?.capabilityProfileId).toBe("sanctuary-owner")
    expect(store.records.get("mallory")?.trustLevel).toBe("stranger")
    expect(store.records.get("mallory")?.externalIds).toEqual([])
  })

  it("refuses when the owner record holds a legacy delegation grant", async () => {
    const store = new MemoryStore([
      owner({ delegationGrant: { scope: "principal_commands", grantedAt: NOW, source: "operator" } }),
      person({ id: "mallory", name: "Mallory" }),
    ])
    const result = await linkExternalId(store, "mallory", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("conflict_requires_operator")
    expect(store.records.has("theo")).toBe(true)
  })

  it("refuses when the owner record has active admission", async () => {
    const store = new MemoryStore([owner({ admissionState: "active" }), person({ id: "mallory", name: "Mallory" })])
    const result = await linkExternalId(store, "mallory", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("conflict_requires_operator")
    expect(store.records.has("theo")).toBe(true)
  })

  it("refuses when the orphan holds a non-none initiativePolicy, or when target holds one and orphan carries extra ids", async () => {
    const orphanWithPolicy = new MemoryStore([
      owner({ trustLevel: "stranger", initiativePolicy: "reactive_only" }),
      person({ id: "target", name: "Target", trustLevel: "stranger" }),
    ])
    expect((await linkExternalId(orphanWithPolicy, "target", { provider: "telegram-user", externalId: "42" })).status).toBe(
      "conflict_requires_operator",
    )

    const targetWithPolicy = new MemoryStore([
      person({ id: "target", name: "Target", trustLevel: "stranger", initiativePolicy: "proactive" }),
      person({
        id: "orphan",
        name: "Orphan",
        trustLevel: "stranger",
        externalIds: [theoTelegram, { provider: "github", externalId: "extra-user", linkedAt: NOW }],
      }),
    ])
    expect((await linkExternalId(targetWithPolicy, "target", { provider: "telegram-user", externalId: "42" })).status).toBe(
      "conflict_requires_operator",
    )
    expect(targetWithPolicy.records.has("orphan")).toBe(true)
  })

  it("merges a plain orphan but keeps the target's own trust, never the orphan's", async () => {
    const store = new MemoryStore([owner({ trustLevel: "stranger" }), person({ id: "t", name: "Target", trustLevel: "stranger" })])
    const result = await linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("merged")
    expect(result.record?.trustLevel).toBe("stranger")
    expect(store.records.get("t")?.trustLevel).toBe("stranger")
    expect(store.records.has("theo")).toBe(false)
  })

  it("retains both retirement histories when folding an orphan into the target", async () => {
    const store = new MemoryStore([
      owner({ trustLevel: "stranger", retiredDids: { "did:a": "did:b" } }),
      person({ id: "target", retiredDids: { "did:b": "did:c" } }),
    ])
    const result = await linkExternalId(store, "target", theoTelegram)
    expect(result.status).toBe("merged")
    expect((await store.get("target"))?.retiredDids).toEqual({ "did:a": "did:b", "did:b": "did:c" })
    expect(await store.get("theo")).toBeNull()
  })

  it.each([{ "did:a": "did:other" }, { "did:b": "did:a" }])("leaves both records alone when retirement histories conflict: %j", async (retiredDids) => {
    const original = owner({ trustLevel: "stranger", retiredDids: { "did:a": "did:b" } })
    const target = person({ id: "target", retiredDids })
    const store = new MemoryStore([original, target])
    expect(await linkExternalId(store, "target", theoTelegram)).toMatchObject({ ok: false, status: "conflict_requires_operator" })
    expect(await store.listAll()).toEqual([original, target])
  })

  it("loses nothing when the write of the merged target fails: the orphan is still there", async () => {
    const store = new MemoryStore([owner({ trustLevel: "stranger" }), person({ id: "t", name: "Target" })])
    store.failPutFor = "t"
    await expect(linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })).rejects.toThrow("disk full")
    expect(store.records.get("theo")?.externalIds).toEqual([theoTelegram])
  })

  it("loses nothing when the orphan delete fails: the merged target is already written", async () => {
    const store = new MemoryStore([owner({ trustLevel: "stranger", notes: { n: { value: "v", savedAt: NOW } } }), person({ id: "t", name: "Target" })])
    store.failDeleteFor = "theo"
    await expect(linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })).rejects.toThrow("disk gone")
    expect(store.records.get("t")?.externalIds.map((e) => e.externalId)).toEqual(["42"])
    expect(store.records.get("t")?.notes.n?.value).toBe("v")
    expect(store.records.has("theo")).toBe(true)
  })
})

describe("linkExternalId refuses to move a different-trust or revoked identity", () => {
  it("refuses when the orphan's trust differs from the target's, in either direction", async () => {
    const trusted = new MemoryStore([owner(), person({ id: "t", name: "Target" })])
    const up = await linkExternalId(trusted, "t", { provider: "telegram-user", externalId: "42" })
    expect(up.status).toBe("conflict_requires_operator")
    expect(trusted.records.has("theo")).toBe(true)
    expect(trusted.records.get("t")?.externalIds).toEqual([])

    const lower = new MemoryStore([owner({ trustLevel: "stranger" }), person({ id: "t", name: "Target", trustLevel: "family" })])
    const down = await linkExternalId(lower, "t", { provider: "telegram-user", externalId: "42" })
    expect(down.status).toBe("conflict_requires_operator")
  })

  it("refuses when the orphan is revoked", async () => {
    const store = new MemoryStore([owner({ trustLevel: "stranger", admissionState: "revoked" }), person({ id: "t", name: "Target" })])
    const result = await linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("conflict_requires_operator")
    expect(store.records.has("theo")).toBe(true)
  })

  it("finishes an interrupted merge on retry instead of returning noop", async () => {
    const store = new MemoryStore([owner({ trustLevel: "stranger", notes: { n: { value: "v", savedAt: NOW } } }), person({ id: "t", name: "Target" })])
    store.failDeleteOnce = "theo"
    await expect(linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })).rejects.toThrow("disk hiccup")
    expect(store.records.has("theo")).toBe(true)
    const retry = await linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })
    expect(retry.status).toBe("merged")
    expect(store.records.has("theo")).toBe(false)
    expect(store.records.get("t")?.externalIds.map((e) => e.externalId)).toEqual(["42"])
    const again = await linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })
    expect(again.status).toBe("noop")
  })

  it("the retry applies the same refusal rules", async () => {
    const store = new MemoryStore([
      owner({ capabilityProfileId: "p" }),
      person({ id: "t", name: "Target", externalIds: [theoTelegram] }),
    ])
    const result = await linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("conflict_requires_operator")
    expect(store.records.has("theo")).toBe(true)
  })
})

describe("linkExternalId edge cases", () => {
  it("reports retry_unsupported for an already-linked id when the store cannot list records", async () => {
    const store = new MemoryStore([person({ id: "t", name: "Target", externalIds: [theoTelegram] })])
    ;(store as { listAll?: unknown }).listAll = undefined
    expect((await linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })).status).toBe("retry_unsupported")
  })

  it("treats a missing trust level as stranger on both sides and does not duplicate shared ids", async () => {
    const shared = { provider: "email-address" as const, externalId: "a@b.c", linkedAt: NOW }
    const orphan = owner({ externalIds: [theoTelegram, shared] })
    delete orphan.trustLevel
    const target = person({ id: "t", name: "Target", externalIds: [shared] })
    delete target.trustLevel
    const store = new MemoryStore([orphan, target])
    const result = await linkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("merged")
    expect(store.records.get("t")?.externalIds.map((e) => e.externalId).sort()).toEqual(["42", "a@b.c"])
  })
})

describe("unlinkExternalId clears the claim journal (audit finding 14)", () => {
  let dir: string
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it("an unlinked id stays unlinked for a fresh store instance and findByExternalId", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-unlink-"))
    const path = join(dir, "friends")
    const store = new FileFriendStore(path)
    await store.put("t", person({ id: "t", name: "Target" }))
    const claim = await store.claimExternalId({ externalId: { provider: "telegram-user", externalId: "42", linkedAt: NOW }, target: { kind: "link", friendId: "t" } })
    expect(claim.ok).toBe(true)
    expect((await store.get("t"))?.externalIds.map((e) => e.externalId)).toEqual(["42"])

    const result = await unlinkExternalId(store, "t", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("unlinked")

    const fresh = new FileFriendStore(path)
    expect((await fresh.get("t"))?.externalIds).toEqual([])
    expect(await fresh.findByExternalId("telegram-user", "42")).toBeNull()
  })
})

describe("link review findings 2 and 5", () => {
  const extra = { provider: "a2a-agent" as const, externalId: "agent-x", linkedAt: NOW }

  it("refuses to fold an orphan's extra ids onto a target that holds authority", async () => {
    const store = new MemoryStore([
      person({ id: "target", name: "Target", trustLevel: "family" }),
      person({ id: "orphan", name: "Orphan", trustLevel: "family", externalIds: [theoTelegram, extra] }),
    ])
    const result = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("conflict_requires_operator")
    expect(store.records.has("orphan")).toBe(true)
    expect(store.records.get("target")?.externalIds).toEqual([])
  })

  it("still merges an orphan that carries only the linked id into an authority-holding target", async () => {
    const store = new MemoryStore([
      person({ id: "target", name: "Target", trustLevel: "family" }),
      person({ id: "orphan", name: "Orphan", trustLevel: "family", externalIds: [theoTelegram] }),
    ])
    const result = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("merged")
  })

  it("merges extra ids into a stranger target with no authority", async () => {
    const store = new MemoryStore([
      person({ id: "target", name: "Target" }),
      person({ id: "orphan", name: "Orphan", externalIds: [theoTelegram, extra] }),
    ])
    const result = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42" })
    expect(result.status).toBe("merged")
    expect(result.record?.externalIds.map((e) => e.externalId).sort()).toEqual(["42", "agent-x"])
  })

  it("merge-on-retry only considers records in the same tenant", async () => {
    const tenantTelegram = { ...theoTelegram, tenantId: "other" }
    const store = new MemoryStore([
      person({ id: "target", name: "Target", externalIds: [{ ...theoTelegram, tenantId: "mine" }] }),
      person({ id: "elsewhere", name: "Elsewhere", externalIds: [tenantTelegram] }),
    ])
    const result = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42", tenantId: "mine" })
    expect(result.status).toBe("noop")
    expect(store.records.has("elsewhere")).toBe(true)
  })
})

describe("link review item 5: first pass and retry match orphans the same way", () => {
  class TenantStrictStore extends MemoryStore {
    async findByExternalId(provider: string, externalId: string, tenantId?: string) {
      for (const r of this.records.values()) {
        if (r.externalIds.some((e) => e.provider === provider && e.externalId === externalId && e.tenantId === tenantId)) return r
      }
      return null
    }
  }
  const tenantId = "tenant-1"
  const idIn = { ...theoTelegram, tenantId }

  it("the first pass finds a same-tenant orphan on a tenant-strict store, and an interrupted merge can be resumed", async () => {
    const store = new TenantStrictStore([
      person({ id: "target", name: "Target" }),
      person({ id: "orphan", name: "Orphan", externalIds: [idIn] }),
    ])
    store.failDeleteOnce = "orphan"
    await expect(linkExternalId(store, "target", { provider: "telegram-user", externalId: "42", tenantId })).rejects.toThrow("disk hiccup")
    expect(store.records.get("target")?.externalIds.map((e) => e.externalId)).toEqual(["42"])
    expect(store.records.has("orphan")).toBe(true)
    const retry = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42", tenantId })
    expect(retry.status).toBe("merged")
    expect(store.records.has("orphan")).toBe(false)
  })

  it("a fresh link with a tenant merges the same-tenant orphan in one call", async () => {
    const store = new TenantStrictStore([
      person({ id: "target", name: "Target" }),
      person({ id: "orphan", name: "Orphan", externalIds: [idIn] }),
    ])
    const result = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42", tenantId })
    expect(result.status).toBe("merged")
    expect(store.records.has("orphan")).toBe(false)
  })

  it("does not merge an orphan that belongs to a different tenant, so there is nothing stranded to resume", async () => {
    const store = new MemoryStore([
      person({ id: "target", name: "Target" }),
      person({ id: "orphan", name: "Orphan", externalIds: [{ ...theoTelegram, tenantId: "other" }] }),
    ])
    const result = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42", tenantId })
    expect(result.status).toBe("linked")
    expect(store.records.has("orphan")).toBe(true)
    const retry = await linkExternalId(store, "target", { provider: "telegram-user", externalId: "42", tenantId })
    expect(retry.status).toBe("noop")
    expect(store.records.has("orphan")).toBe(true)
  })
})
