import { describe, it, expect, afterEach } from "vitest"
import { mkdtempSync, rmSync, existsSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import * as fsPromises from "fs/promises"

import { FileMissionStore, missionsDirFor } from "../index"
import type { MissionRecord, MissionStore } from "../index"

const NOW = "2026-03-14T18:00:00.000Z"

/** In-file MissionStore fake, mirroring the MemoryGrantStore/MemoryStore idiom:
 * a public Map, constructor `initial: T[] = []`, `?? null` on misses,
 * `Array.from(map.values())` for listAll, a `findByMissionKey` scan. Re-declared
 * in each test file that needs it (the project's in-file-fake convention). */
export class MemoryMissionStore implements MissionStore {
  readonly missions = new Map<string, MissionRecord>()
  constructor(initial: MissionRecord[] = []) {
    for (const m of initial) this.missions.set(m.id, m)
  }
  async get(id: string) {
    return this.missions.get(id) ?? null
  }
  async put(id: string, mission: MissionRecord) {
    this.missions.set(id, mission)
  }
  async delete(id: string) {
    this.missions.delete(id)
  }
  async findByMissionKey(missionKey: string) {
    for (const m of this.missions.values()) {
      if (m.missionKey === missionKey) return m
    }
    return null
  }
  async listAll() {
    return Array.from(this.missions.values())
  }
}

function mission(overrides: Partial<MissionRecord> = {}): MissionRecord {
  return {
    id: "m-1",
    missionKey: "PROJ-1234",
    title: "Ship the ledger",
    status: "active",
    participants: [{ agentId: "agent-a" }],
    outcomes: [],
    learnings: {},
    createdAt: NOW,
    updatedAt: NOW,
    schemaVersion: 1,
    ...overrides,
  }
}

describe("missionsDirFor", () => {
  it("returns the sibling _missions dir under the friends dir", () => {
    expect(missionsDirFor("/bundle/friends")).toBe(join("/bundle/friends", "_missions"))
  })
})

describe("FileMissionStore", () => {
  let dir: string

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it("mkdirs the missions dir on construction", () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = join(dir, "_missions")
    new FileMissionStore(missionsPath)
    expect(existsSync(missionsPath)).toBe(true)
  })

  it("put then get round-trips a mission (one JSON per mission, filename <id>.json)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = missionsDirFor(dir)
    const store = new FileMissionStore(missionsPath)
    await store.put("m-1", mission({ learnings: { gotcha: { value: "rebase", savedAt: NOW } } }))
    const loaded = await store.get("m-1")
    expect(loaded?.id).toBe("m-1")
    expect(loaded?.missionKey).toBe("PROJ-1234")
    expect(loaded?.learnings.gotcha.value).toBe("rebase")
    // The file is named by the record id.
    expect(existsSync(join(missionsPath, "m-1.json"))).toBe(true)
  })

  it("get returns null for a missing mission", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    expect(await store.get("nope")).toBeNull()
  })

  it("listAll returns all missions and ignores non-json files", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = missionsDirFor(dir)
    const store = new FileMissionStore(missionsPath)
    await store.put("m-1", mission({ id: "m-1", missionKey: "K1" }))
    await store.put("m-2", mission({ id: "m-2", missionKey: "K2" }))
    await fsPromises.writeFile(join(missionsPath, "README.txt"), "not a mission", "utf-8")
    const all = await store.listAll()
    expect(all.map((m) => m.id).sort()).toEqual(["m-1", "m-2"])
  })

  it("surfaces corrupt or mismatched mission files on get, listAll, and findByMissionKey instead of swallowing them (#224)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = missionsDirFor(dir)
    const store = new FileMissionStore(missionsPath)
    await store.put("m-1", mission())

    // Invalid JSON
    await fsPromises.writeFile(join(missionsPath, "broken.json"), "{not json", "utf-8")
    await expect(store.get("broken")).rejects.toThrow("corrupt mission file broken.json: invalid JSON")
    await expect(store.listAll()).rejects.toThrow("corrupt mission file broken.json: invalid JSON")
    await expect(store.findByMissionKey("PROJ-1234")).rejects.toThrow("corrupt mission file broken.json: invalid JSON")
    await fsPromises.unlink(join(missionsPath, "broken.json"))

    // Non-object JSON
    await fsPromises.writeFile(join(missionsPath, "bad.json"), "[1,2,3]", "utf-8")
    await expect(store.get("bad")).rejects.toThrow("corrupt mission file bad.json: expected a JSON object")
    await expect(store.listAll()).rejects.toThrow("corrupt mission file bad.json: expected a JSON object")
    await fsPromises.unlink(join(missionsPath, "bad.json"))

    // Mismatched id / missing missionKey
    await fsPromises.writeFile(join(missionsPath, "m-2.json"), JSON.stringify({ id: "m-other", missionKey: "K2" }), "utf-8")
    await expect(store.get("m-2")).rejects.toThrow("corrupt mission file m-2.json: missing or mismatched id/missionKey")
    await fsPromises.writeFile(join(missionsPath, "m-2.json"), JSON.stringify({ id: "m-2", missionKey: "   " }), "utf-8")
    await expect(store.get("m-2")).rejects.toThrow("corrupt mission file m-2.json: missing or mismatched id/missionKey")
    await fsPromises.unlink(join(missionsPath, "m-2.json"))

    // Unsafe .json filename in _missions
    await fsPromises.writeFile(join(missionsPath, "_weird.json"), JSON.stringify({ id: "_weird", missionKey: "K" }), "utf-8")
    await expect(store.listAll()).rejects.toThrow("corrupt mission file _weird.json: invalid mission id")
    await fsPromises.unlink(join(missionsPath, "_weird.json"))

    // Non-ENOENT file read error (directory where mission file should be -> EISDIR)
    await fsPromises.mkdir(join(missionsPath, "asdir.json"))
    await expect(store.get("asdir")).rejects.toMatchObject({ code: "EISDIR" })
    await fsPromises.rmdir(join(missionsPath, "asdir.json"))

    // Clean store works again
    const all = await store.listAll()
    expect(all.map((m) => m.id)).toEqual(["m-1"])
  })

  it("listAll returns [] on ENOENT if the missions directory is absent and rejects on non-ENOENT directory errors (#224)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = missionsDirFor(dir)
    const store = new FileMissionStore(missionsPath)
    await fsPromises.rmdir(missionsPath)
    expect(await store.listAll()).toEqual([])

    await fsPromises.writeFile(missionsPath, "not a directory", "utf-8")
    await expect(store.listAll()).rejects.toMatchObject({ code: "ENOTDIR" })
  })

  it("put writes atomically with no temp files left behind and refuses a mismatched id", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = missionsDirFor(dir)
    const store = new FileMissionStore(missionsPath)
    await expect(store.put("m-1", mission({ id: "m-2" }))).rejects.toThrow("mission id is invalid")
    await store.put("m-1", mission({ id: "m-1" }))
    await store.put("m-1", mission({ id: "m-1", status: "succeeded" }))
    expect(await fsPromises.readdir(missionsPath)).toEqual(["m-1.json"])
    expect((await store.get("m-1"))?.status).toBe("succeeded")
  })

  it("findByMissionKey returns the record whose missionKey matches, and null when none", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put("m-1", mission({ id: "m-1", missionKey: "PROJ-1234" }))
    await store.put("m-2", mission({ id: "m-2", missionKey: "repo#42" }))
    const found = await store.findByMissionKey("repo#42")
    expect(found?.id).toBe("m-2")
    expect(await store.findByMissionKey("does-not-exist")).toBeNull()
  })

  it("delete removes a mission; deleting a missing mission is a safe noop (ENOENT)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put("m-1", mission())
    await store.delete("m-1")
    expect(await store.get("m-1")).toBeNull()
    await expect(store.delete("m-1")).resolves.toBeUndefined()
  })

  it("rethrows a non-ENOENT delete error", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    // A folder where the mission file would be: unlink fails with a code other than ENOENT.
    await fsPromises.mkdir(join(missionsDirFor(dir), "blocker.json"))
    await expect(store.delete("blocker")).rejects.toMatchObject({ code: expect.not.stringMatching(/^ENOENT$/) })
  })

  it("normalize: defaults a missing status to 'active' and a missing schemaVersion to 1", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = missionsDirFor(dir)
    new FileMissionStore(missionsPath)
    // Hand-write a malformed mission missing status + schemaVersion.
    await fsPromises.writeFile(
      join(missionsPath, "m-x.json"),
      JSON.stringify({ id: "m-x", missionKey: "K", title: "T", participants: [], outcomes: [], learnings: {}, createdAt: NOW, updatedAt: NOW }),
      "utf-8",
    )
    const store = new FileMissionStore(missionsPath)
    const loaded = await store.get("m-x")
    expect(loaded?.status).toBe("active")
    expect(loaded?.schemaVersion).toBe(1)
  })

  it("normalize: defaults a missing title to the missionKey, empty collections, and fills missing timestamps", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const missionsPath = missionsDirFor(dir)
    new FileMissionStore(missionsPath)
    // Only id + missionKey present — title/participants/outcomes/learnings AND
    // createdAt/updatedAt are all absent, exercising every normalize fallback arm.
    await fsPromises.writeFile(
      join(missionsPath, "m-y.json"),
      JSON.stringify({ id: "m-y", missionKey: "PROJ-9" }),
      "utf-8",
    )
    const store = new FileMissionStore(missionsPath)
    const loaded = await store.get("m-y")
    expect(loaded?.title).toBe("PROJ-9")
    expect(loaded?.participants).toEqual([])
    expect(loaded?.outcomes).toEqual([])
    expect(loaded?.learnings).toEqual({})
    expect(loaded?.importedLearnings).toBeUndefined()
    expect(loaded?.coordination).toBeUndefined()
    // Missing timestamps are filled with valid ISO strings (the `: new Date()` arm).
    expect(() => new Date(loaded!.createdAt).toISOString()).not.toThrow()
    expect(loaded?.createdAt).not.toBe("")
    expect(() => new Date(loaded!.updatedAt).toISOString()).not.toThrow()
    expect(loaded?.updatedAt).not.toBe("")
  })

  it("normalize: preserves importedLearnings through a round-trip", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put(
      "m-1",
      mission({ importedLearnings: { "agent-b": { fact: { value: "theirs", importedAt: NOW } } } }),
    )
    const loaded = await store.get("m-1")
    expect(loaded?.importedLearnings?.["agent-b"].fact.value).toBe("theirs")
  })

  it("normalize: preserves the coordination sub-object through a round-trip (brick 5)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put(
      "m-1",
      mission({
        coordination: {
          assignee: { agentId: "agent-b" },
          assignedAt: NOW,
          log: [{ intent: "accept", fromAgentId: "agent-b", at: NOW, provenance: { origin: "imported", assertedBy: { agentId: "agent-b" } } }],
        },
      }),
    )
    const loaded = await store.get("m-1")
    expect(loaded?.coordination?.assignee?.agentId).toBe("agent-b")
    expect(loaded?.coordination?.assignedAt).toBe(NOW)
    expect(loaded?.coordination?.log[0].intent).toBe("accept")
  })

  it("normalize: preserves first-party delegations (incl. the assignee) through a round-trip (gap-1 + finding 1)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put("m-1", mission({ delegations: { "req-1": { task: { requestId: "req-1", summary: "Audit auth" }, assignee: { agentId: "agent-b" }, provenance: { origin: "first_party" } } } }))
    const loaded = await store.get("m-1")
    expect(loaded?.delegations?.["req-1"].task.summary).toBe("Audit auth")
    expect(loaded?.delegations?.["req-1"].provenance.origin).toBe("first_party")
    // The assignee MUST survive the file round-trip — the result-import enforcement
    // (security-review inc-2 finding 1) reads it; if the file store dropped it, a
    // file-backed deployment would fail closed on every legitimate result.
    expect(loaded?.delegations?.["req-1"].assignee).toEqual({ agentId: "agent-b" })
  })

  it("normalize: preserves imported delegations through a round-trip (gap-1)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put("m-1", mission({ importedDelegations: { "agent-a": { "req-1": { task: { requestId: "req-1", summary: "theirs" }, provenance: { origin: "imported", assertedBy: { agentId: "agent-a" }, importedAt: NOW } } } } }))
    const loaded = await store.get("m-1")
    expect(loaded?.importedDelegations?.["agent-a"]["req-1"].task.summary).toBe("theirs")
    expect(loaded?.importedDelegations?.["agent-a"]["req-1"].provenance.origin).toBe("imported")
  })

  it("normalize: preserves first-party results through a round-trip (gap-2)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put("m-1", mission({ results: { "req-1": { requestId: "req-1", summary: "B's deliverable", provenance: { origin: "first_party" } } } }))
    const loaded = await store.get("m-1")
    expect(loaded?.results?.["req-1"].summary).toBe("B's deliverable")
    expect(loaded?.results?.["req-1"].provenance?.origin).toBe("first_party")
  })

  it("normalize: preserves imported results through a round-trip (gap-2)", async () => {
    dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
    const store = new FileMissionStore(missionsDirFor(dir))
    await store.put("m-1", mission({ importedResults: { "agent-b": { "req-1": { requestId: "req-1", summary: "their deliverable", provenance: { origin: "imported", assertedBy: { agentId: "agent-b" }, importedAt: NOW } } } } }))
    const loaded = await store.get("m-1")
    expect(loaded?.importedResults?.["agent-b"]["req-1"].summary).toBe("their deliverable")
    expect(loaded?.importedResults?.["agent-b"]["req-1"].provenance?.origin).toBe("imported")
  })

  describe("ids that would leave the missions directory", () => {
    it("get does not read a JSON file outside the missions directory", async () => {
      dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
      const store = new FileMissionStore(missionsDirFor(dir))
      await fsPromises.writeFile(join(dir, "friend-1.json"), JSON.stringify({ id: "friend-1", missionKey: "not-a-mission" }))
      expect(await store.get("../friend-1")).toBeNull()
    })

    it("put refuses an id that leaves the missions directory and writes nothing there", async () => {
      dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
      const store = new FileMissionStore(missionsDirFor(dir))
      await expect(store.put("../escaped", mission({ id: "../escaped" }))).rejects.toThrow("mission id is invalid")
      expect(existsSync(join(dir, "escaped.json"))).toBe(false)
    })

    it("delete refuses an id that leaves the missions directory and removes nothing", async () => {
      dir = mkdtempSync(join(tmpdir(), "friends-missions-"))
      const store = new FileMissionStore(missionsDirFor(dir))
      await fsPromises.writeFile(join(dir, "friend-1.json"), "{}")
      await expect(store.delete("../friend-1")).rejects.toThrow("mission id is invalid")
      expect(existsSync(join(dir, "friend-1.json"))).toBe(true)
    })
  })
})
