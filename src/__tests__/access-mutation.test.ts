import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import {
  FileFriendStore,
  MemoryAuditSink,
  isAdmissionState,
  isInitiativePolicy,
  setFriendAccess,
} from "../index"
import type { FriendRecord, FriendStore } from "../index"

const NOW = "2026-06-15T12:00:00.000Z"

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

function peer(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "peer-1",
    name: "PeerBot",
    role: "agent-peer",
    trustLevel: "friend",
    admissionState: "unverified",
    initiativePolicy: "none",
    connections: [],
    externalIds: [{ provider: "a2a-agent", externalId: "agent-peer-1", linkedAt: NOW }],
    tenantMemberships: [],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: NOW,
    updatedAt: NOW,
    schemaVersion: 1,
    kind: "agent",
    agentMeta: {
      bundleName: "peerbot",
      familiarity: 1,
      sharedMissions: [],
      outcomes: [],
      identity: { did: "did:key:zPeer1" },
      a2a: { agentId: "agent-peer-1", did: "did:key:zPeer1" },
    },
    ...overrides,
  }
}

describe("access-mutation type guards", () => {
  it("validates admissionState and initiativePolicy enums", () => {
    for (const s of ["unverified", "active", "revoked"]) expect(isAdmissionState(s)).toBe(true)
    expect(isAdmissionState("approved")).toBe(false)
    expect(isAdmissionState(1)).toBe(false)

    for (const p of ["none", "reactive_only", "request_follow_up_only", "proactive"]) {
      expect(isInitiativePolicy(p)).toBe(true)
    }
    expect(isInitiativePolicy("always")).toBe(false)
    expect(isInitiativePolicy(null)).toBe(false)
  })
})

describe("setFriendAccess", () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("updates admissionState, initiativePolicy, and capabilityProfileId without changing trustLevel, and audits", async () => {
    const store = new MemoryStore([peer()])
    const audit = new MemoryAuditSink()

    const granted = await setFriendAccess(
      store,
      "peer-1",
      {
        admissionState: "active",
        initiativePolicy: "request_follow_up_only",
        capabilityProfileId: "  collab-reader  ",
      },
      { sink: audit, actor: "owner:stdio", originSense: "stdio" },
    )

    expect(granted.ok).toBe(true)
    expect(granted.status).toBe("updated")
    expect(granted.record?.trustLevel).toBe("friend")
    expect(granted.record?.admissionState).toBe("active")
    expect(granted.record?.initiativePolicy).toBe("request_follow_up_only")
    expect(granted.record?.capabilityProfileId).toBe("collab-reader")

    expect(audit.list()).toEqual([
      {
        action: "set_access",
        targetId: "peer-1",
        targetDid: "did:key:zPeer1",
        level: "friend",
        admissionState: "active",
        initiativePolicy: "request_follow_up_only",
        capabilityProfileId: "collab-reader",
        actor: "owner:stdio",
        originSense: "stdio",
        ts: expect.any(String),
      },
    ])

    // Clearing capabilityProfileId with null removes the property and records null in the audit log.
    const cleared = await setFriendAccess(store, "peer-1", { capabilityProfileId: null }, { sink: audit })
    expect(cleared.ok).toBe(true)
    expect(cleared.record?.capabilityProfileId).toBeUndefined()
    expect("capabilityProfileId" in cleared.record!).toBe(false)
    expect(audit.list()[1]).toMatchObject({
      action: "set_access",
      targetId: "peer-1",
      level: "friend",
      capabilityProfileId: null,
      actor: "unknown",
    })
    expect(audit.list()[1].originSense).toBeUndefined()
  })

  it("omits targetDid and defaults missing trustLevel to stranger in audit records", async () => {
    const human = peer({
      id: "h-1",
      name: "Bob",
      kind: "human",
      agentMeta: undefined,
      trustLevel: undefined,
    })
    const store = new MemoryStore([human])
    const audit = new MemoryAuditSink()

    const result = await setFriendAccess(store, "h-1", { admissionState: "active" }, { sink: audit, actor: "owner" })
    expect(result.ok).toBe(true)
    expect(audit.list()[0]).toMatchObject({
      action: "set_access",
      targetId: "h-1",
      level: "stranger",
      admissionState: "active",
      actor: "owner",
    })
    expect(audit.list()[0].targetDid).toBeUndefined()
  })

  it("fails closed on authority-granting updates while trustReset is pending, allowing only lock-down", async () => {
    const resetPeer = peer({
      trustLevel: "stranger",
      admissionState: "unverified",
      initiativePolicy: "none",
      capabilityProfileId: "stale-profile",
      trustReset: {
        at: NOW,
        reason: "did_changed",
        previousDid: "did:key:zOld",
        previousTrust: "family",
      },
    })
    const store = new MemoryStore([resetPeer])
    const audit = new MemoryAuditSink()

    const grantCases = [
      { admissionState: "active" as const },
      { initiativePolicy: "reactive_only" as const },
      { initiativePolicy: "request_follow_up_only" as const },
      { initiativePolicy: "proactive" as const },
      { capabilityProfileId: "new-profile" },
      { admissionState: "revoked" as const, initiativePolicy: "proactive" as const },
    ]
    for (const input of grantCases) {
      const blocked = await setFriendAccess(store, "peer-1", input, { sink: audit, actor: "owner" })
      expect(blocked.ok, JSON.stringify(input)).toBe(false)
      expect(blocked.status, JSON.stringify(input)).toBe("conflict_requires_operator")
    }
    expect(store.putCalls).toBe(0)
    expect(audit.list()).toHaveLength(0)

    // Lock-down updates are permitted and preserve trustReset.
    const lockedDown = await setFriendAccess(
      store,
      "peer-1",
      { admissionState: "revoked", initiativePolicy: "none", capabilityProfileId: null },
      { sink: audit, actor: "owner" },
    )
    expect(lockedDown.ok).toBe(true)
    expect(lockedDown.record?.admissionState).toBe("revoked")
    expect(lockedDown.record?.initiativePolicy).toBe("none")
    expect(lockedDown.record?.capabilityProfileId).toBeUndefined()
    expect(lockedDown.record?.trustReset?.reason).toBe("did_changed")
    expect(audit.list()).toHaveLength(1)
  })

  it("rejects zero-field calls, invalid enums, blank capabilityProfileId, and missing friends without auditing", async () => {
    const store = new MemoryStore([peer()])
    const audit = new MemoryAuditSink()

    for (const bad of [
      {},
      { admissionState: "approved" as unknown as "active" },
      { initiativePolicy: "auto" as unknown as "proactive" },
      { capabilityProfileId: "" },
      { capabilityProfileId: "   " },
      { capabilityProfileId: 123 as unknown as string },
    ]) {
      const r = await setFriendAccess(store, "peer-1", bad, { sink: audit, actor: "owner" })
      expect(r.ok, JSON.stringify(bad)).toBe(false)
      expect(r.status, JSON.stringify(bad)).toBe("invalid")
    }

    const missing = await setFriendAccess(store, "ghost", { admissionState: "active" }, { sink: audit, actor: "owner" })
    expect(missing).toEqual({ ok: false, status: "not_found", message: "friend record not found" })
    expect(store.putCalls).toBe(0)
    expect(audit.list()).toHaveLength(0)
  })

  it("works without an audit sink and round-trips through FileFriendStore including name lookup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-access-"))
    dirs.push(dir)
    const store = new FileFriendStore(join(dir, "friends"))
    await store.put("peer-1", peer())

    const res = await setFriendAccess(store, "PeerBot", {
      admissionState: "active",
      initiativePolicy: "reactive_only",
      capabilityProfileId: "repo-helper",
    })
    expect(res.ok).toBe(true)

    const loaded = await store.get("peer-1")
    expect(loaded).toMatchObject({
      admissionState: "active",
      initiativePolicy: "reactive_only",
      capabilityProfileId: "repo-helper",
      trustLevel: "friend",
    })
  })
})
