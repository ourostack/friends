import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import {
  FileFriendStore,
  isRelationshipPolicyPrimitive,
  isRelationshipPolicyProvenance,
  removeRelationshipPreference,
  setRelationshipPreference,
} from "../index"
import type { FriendRecord, FriendStore } from "../index"

const NOW = new Date("2026-06-15T12:00:00.000Z")
const FUTURE = "2027-01-01T00:00:00.000Z"
const PAST = "2026-01-01T00:00:00.000Z"

class MemoryStore implements FriendStore {
  readonly records = new Map<string, FriendRecord>()
  putCalls = 0
  constructor(initial: FriendRecord[] = []) {
    for (const f of initial) this.records.set(f.id, f)
  }
  async get(id: string) {
    return this.records.get(id) ?? null
  }
  async put(id: string, record: FriendRecord) {
    this.putCalls += 1
    this.records.set(id, record)
  }
  async delete(id: string) {
    this.records.delete(id)
  }
  async findByExternalId(provider: string, externalId: string, tenantId?: string) {
    for (const r of this.records.values()) {
      if (r.externalIds.some((e) => e.provider === provider && e.externalId === externalId && e.tenantId === tenantId)) {
        return r
      }
    }
    return null
  }
  async listAll() {
    return Array.from(this.records.values())
  }
}

function friend(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "f-1",
    name: "Alice",
    role: "friend",
    trustLevel: "friend",
    connections: [],
    externalIds: [{ provider: "github", externalId: "alice", linkedAt: NOW.toISOString() }],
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

describe("relationshipPolicy type guards", () => {
  it("validates provenance and primitive values", () => {
    expect(isRelationshipPolicyProvenance("stated")).toBe(true)
    expect(isRelationshipPolicyProvenance("observed")).toBe(true)
    expect(isRelationshipPolicyProvenance("default")).toBe(true)
    expect(isRelationshipPolicyProvenance("guessed")).toBe(false)
    expect(isRelationshipPolicyProvenance(1)).toBe(false)

    expect(isRelationshipPolicyPrimitive("concise")).toBe(true)
    expect(isRelationshipPolicyPrimitive(30)).toBe(true)
    expect(isRelationshipPolicyPrimitive(false)).toBe(true)
    expect(isRelationshipPolicyPrimitive(Number.NaN)).toBe(false)
    expect(isRelationshipPolicyPrimitive(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isRelationshipPolicyPrimitive({ nested: true })).toBe(false)
  })
})

describe("setRelationshipPreference", () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("sets string, number, and boolean preferences with version increments and canonical expiry", async () => {
    const store = new MemoryStore([friend()])

    const first = await setRelationshipPreference(
      store,
      "f-1",
      {
        key: "verbosity",
        value: "concise",
        provenance: "observed",
        source: "session:1",
        expiresAt: "2027-03-01T00:30:00+02:00",
      },
      NOW,
    )
    expect(first.ok).toBe(true)
    expect(first.status).toBe("saved")
    expect(first.record?.relationshipPolicy).toEqual({
      schemaVersion: 1,
      version: 1,
      preferences: {
        verbosity: {
          value: "concise",
          provenance: "observed",
          version: 1,
          source: "session:1",
          expiresAt: "2027-02-28T22:30:00.000Z",
        },
      },
    })

    const second = await setRelationshipPreference(
      store,
      "f-1",
      {
        key: "reminderLeadMinutes",
        value: 15,
        provenance: "default",
        source: "defaults:v1",
      },
      NOW,
    )
    expect(second.record?.relationshipPolicy?.version).toBe(2)
    expect(second.record?.relationshipPolicy?.preferences.reminderLeadMinutes).toEqual({
      value: 15,
      provenance: "default",
      version: 1,
      source: "defaults:v1",
    })

    const third = await setRelationshipPreference(
      store,
      "f-1",
      {
        key: "useBullets",
        value: true,
        provenance: "stated",
        source: "owner:stdio",
      },
      NOW,
    )
    expect(third.record?.relationshipPolicy?.version).toBe(3)
    expect(third.record?.relationshipPolicy?.preferences.useBullets.value).toBe(true)
  })

  it("enforces stated > observed > default precedence on active entries unless override is true", async () => {
    const store = new MemoryStore([friend()])

    await setRelationshipPreference(
      store,
      "f-1",
      { key: "tone", value: "direct", provenance: "stated", source: "user:1", expiresAt: FUTURE },
      NOW,
    )

    const lowerBlocked = await setRelationshipPreference(
      store,
      "f-1",
      { key: "tone", value: "casual", provenance: "observed", source: "agent:2" },
      NOW,
    )
    expect(lowerBlocked.ok).toBe(false)
    expect(lowerBlocked.status).toBe("override_required")
    expect(store.records.get("f-1")?.relationshipPolicy?.preferences.tone.value).toBe("direct")

    const defaultBlocked = await setRelationshipPreference(
      store,
      "f-1",
      { key: "tone", value: "neutral", provenance: "default", source: "defaults" },
      NOW,
    )
    expect(defaultBlocked.status).toBe("override_required")

    // Equal provenance replaces without override and increments entry version.
    const sameProvenance = await setRelationshipPreference(
      store,
      "f-1",
      { key: "tone", value: "terse", provenance: "stated", source: "user:2" },
      NOW,
    )
    expect(sameProvenance.ok).toBe(true)
    expect(sameProvenance.record?.relationshipPolicy?.preferences.tone).toEqual({
      value: "terse",
      provenance: "stated",
      version: 2,
      source: "user:2",
    })

    // Explicit override replaces active higher provenance.
    const overridden = await setRelationshipPreference(
      store,
      "f-1",
      { key: "tone", value: "warm", provenance: "observed", source: "agent:3", override: true },
      NOW,
    )
    expect(overridden.ok).toBe(true)
    expect(overridden.record?.relationshipPolicy?.preferences.tone.version).toBe(3)
    expect(overridden.record?.relationshipPolicy?.preferences.tone.provenance).toBe("observed")

    // Higher provenance replaces lower without override.
    const promoted = await setRelationshipPreference(
      store,
      "f-1",
      { key: "tone", value: "formal", provenance: "stated", source: "user:3" },
      NOW,
    )
    expect(promoted.ok).toBe(true)
    expect(promoted.record?.relationshipPolicy?.preferences.tone.version).toBe(4)
  })

  it("allows lower provenance without override when the existing entry is expired", async () => {
    const store = new MemoryStore([
      friend({
        relationshipPolicy: {
          schemaVersion: 1,
          version: 1,
          preferences: {
            digestHour: {
              value: 9,
              provenance: "stated",
              version: 1,
              source: "user:old",
              expiresAt: PAST,
            },
          },
        },
      }),
    ])

    const replaced = await setRelationshipPreference(
      store,
      "f-1",
      { key: "digestHour", value: 10, provenance: "default", source: "defaults:v2" },
      NOW,
    )
    expect(replaced.ok).toBe(true)
    expect(replaced.record?.relationshipPolicy?.preferences.digestHour).toEqual({
      value: 10,
      provenance: "default",
      version: 2,
      source: "defaults:v2",
    })
  })

  it("uses Object.hasOwn so prototype keys like toString work safely and rejects forbidden keys", async () => {
    const store = new MemoryStore([friend()])

    for (const forbidden of ["", "   ", "__proto__", "constructor", "prototype"]) {
      const bad = await setRelationshipPreference(
        store,
        "f-1",
        { key: forbidden, value: "x", provenance: "stated", source: "user:1" },
        NOW,
      )
      expect(bad.ok, forbidden).toBe(false)
      expect(bad.status, forbidden).toBe("invalid")
    }
    expect(
      (
        await setRelationshipPreference(
          store,
          "f-1",
          { key: 123 as unknown as string, value: "x", provenance: "stated", source: "user:1" },
          NOW,
        )
      ).status,
    ).toBe("invalid")

    // `toString` is on Object.prototype, not an own preference key.
    const toStringPref = await setRelationshipPreference(
      store,
      "f-1",
      { key: "toString", value: "safe", provenance: "default", source: "defaults" },
      NOW,
    )
    expect(toStringPref.ok).toBe(true)
    expect(toStringPref.record?.relationshipPolicy?.preferences.toString.value).toBe("safe")
  })

  it("rejects invalid value, provenance, source, expiresAt, calendar rollover, and missing friends", async () => {
    const store = new MemoryStore([friend()])

    const invalidCases = [
      { key: "k", value: Number.NaN, provenance: "stated" as const, source: "s" },
      { key: "k", value: { a: 1 } as unknown as string, provenance: "stated" as const, source: "s" },
      { key: "k", value: "v", provenance: "guessed" as unknown as "stated", source: "s" },
      { key: "k", value: "v", provenance: "stated" as const, source: "   " },
      { key: "k", value: "v", provenance: "stated" as const, source: 7 as unknown as string },
      { key: "k", value: "v", provenance: "stated" as const, source: "s", expiresAt: "tomorrow" },
      { key: "k", value: "v", provenance: "stated" as const, source: "s", expiresAt: "2026-02-29" },
      { key: "k", value: "v", provenance: "stated" as const, source: "s", expiresAt: "2026-02-30T00:00:00Z" },
      { key: "k", value: "v", provenance: "stated" as const, source: "s", expiresAt: "2026-04-31T12:00:00Z" },
      { key: "k", value: "v", provenance: "stated" as const, source: "s", expiresAt: 42 as unknown as string },
    ]
    for (const input of invalidCases) {
      const result = await setRelationshipPreference(store, "f-1", input, NOW)
      expect(result.ok, JSON.stringify(input)).toBe(false)
      expect(result.status, JSON.stringify(input)).toBe("invalid")
    }
    expect(store.putCalls).toBe(0)

    const missing = await setRelationshipPreference(
      store,
      "missing",
      { key: "k", value: "v", provenance: "stated", source: "s" },
      NOW,
    )
    expect(missing).toEqual({ ok: false, status: "not_found", message: "friend record not found" })
  })

  it("uses the default clock and round-trips through FileFriendStore including name lookup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-rel-policy-"))
    dirs.push(dir)
    const store = new FileFriendStore(join(dir, "friends"))
    await store.put("f-1", friend({ id: "f-1", name: "Alice" }))

    const saved = await setRelationshipPreference(store, "Alice", {
      key: "summaryStyle",
      value: "bullets",
      provenance: "stated",
      source: "owner:stdio",
      expiresAt: "2028-02-29",
    })
    expect(saved.ok).toBe(true)

    const reloaded = await store.get("f-1")
    expect(reloaded?.relationshipPolicy).toEqual({
      schemaVersion: 1,
      version: 1,
      preferences: {
        summaryStyle: {
          value: "bullets",
          provenance: "stated",
          version: 1,
          source: "owner:stdio",
          expiresAt: "2028-02-29T00:00:00.000Z",
        },
      },
    })
  })
})

describe("removeRelationshipPreference", () => {
  it("removes an existing key, preserves siblings, and returns noop when absent", async () => {
    const store = new MemoryStore([
      friend({
        relationshipPolicy: {
          schemaVersion: 1,
          version: 2,
          preferences: {
            keep: { value: true, provenance: "default", version: 1, source: "defaults" },
            drop: { value: "old", provenance: "stated", version: 1, source: "user:1" },
          },
        },
      }),
    ])

    const removed = await removeRelationshipPreference(store, "f-1", { key: "drop" }, NOW)
    expect(removed.ok).toBe(true)
    expect(removed.status).toBe("updated")
    expect(removed.record?.relationshipPolicy).toEqual({
      schemaVersion: 1,
      version: 3,
      preferences: {
        keep: { value: true, provenance: "default", version: 1, source: "defaults" },
      },
    })

    const putsBeforeNoop = store.putCalls
    const noop = await removeRelationshipPreference(store, "f-1", { key: "drop" })
    expect(noop.ok).toBe(true)
    expect(noop.status).toBe("noop")
    expect(store.putCalls).toBe(putsBeforeNoop)
  })

  it("handles missing relationshipPolicy, forbidden keys, and missing friend", async () => {
    const store = new MemoryStore([friend()])

    const noopNoPolicy = await removeRelationshipPreference(store, "f-1", { key: "toString" }, NOW)
    expect(noopNoPolicy.ok).toBe(true)
    expect(noopNoPolicy.status).toBe("noop")
    expect(store.putCalls).toBe(0)

    const badKey = await removeRelationshipPreference(store, "f-1", { key: "__proto__" }, NOW)
    expect(badKey.ok).toBe(false)
    expect(badKey.status).toBe("invalid")

    const missing = await removeRelationshipPreference(store, "missing", { key: "tone" }, NOW)
    expect(missing).toEqual({ ok: false, status: "not_found", message: "friend record not found" })
  })
})
