import fs, { chmodSync, mkdtempSync, readdirSync, rmSync } from "fs"
import { syncBuiltinESMExports } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { FileFriendStore, FileGrantStore, FileMissionStore } from "../index"
import type { FriendRecord, MissionRecord, ShareGrant } from "../index"

const onWindows = process.platform === "win32"
const at = "2026-01-01T00:00:00.000Z"
const externalId = { provider: "local" as const, externalId: "jordan", linkedAt: at }
const claims = "_external-id-claims"

function record(totalTokens: number): FriendRecord {
  return {
    id: "rec-1", name: "Jordan", role: "friend", trustLevel: "friend", connections: [], externalIds: [], tenantMemberships: [],
    toolPreferences: {}, notes: {}, totalTokens, createdAt: at, updatedAt: at, schemaVersion: 1,
  }
}

function failure(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/** Replaces functions of `fs`, also for modules that imported them by name. */
function patch(target: object, functions: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(functions)) vi.spyOn(target as Record<string, () => unknown>, name).mockImplementation(value as () => unknown)
  syncBuiltinESMExports()
}

// The Windows job in .github/workflows/ax-xray.yml runs this file too: only there does a real disk refuse what #5358 in ourostack/ouroboros ran into.
describe("FileFriendStore on disk", () => {
  let root: string
  let friendsPath: string
  let store: FileFriendStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "friends-disk-"))
    friendsPath = join(root, "friends")
    store = new FileFriendStore(friendsPath)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  })

  async function claim(friendId = "rec-1"): Promise<unknown> {
    return store.claimExternalId({ externalId, target: { kind: "link", friendId } })
  }

  it("saves, replaces and deletes a friend, and leaves no temporary file", async () => {
    await store.put("rec-1", record(1))
    await store.put("rec-1", record(2))
    expect((await store.get("rec-1"))?.totalTokens).toBe(2)
    expect(readdirSync(friendsPath)).toEqual(["rec-1.json"])
    await store.delete("rec-1")
    expect(readdirSync(friendsPath)).toEqual([])
  })

  it("claims an identity, finds the claim again and releases it", async () => {
    await store.put("rec-1", { ...record(1), recordIncarnation: "11111111-1111-4111-8111-111111111111", recordGeneration: 0 })
    expect(await claim()).toMatchObject({ ok: true, status: "linked" })
    expect(await claim()).toMatchObject({ ok: true, status: "already_claimed" })
    expect(readdirSync(join(friendsPath, claims))).toHaveLength(1)
    await store.releaseExternalId("rec-1", externalId)
    expect(readdirSync(join(friendsPath, claims))).toEqual([])
  })

  it.each(["ordinary", "shared"])("keeps the saved %s record and reports the save error when clean-up fails too", async (mode) => {
    const writer = mode === "shared" ? new FileFriendStore(friendsPath, { sharedRecords: 1, maxSyncBytes: 16_384 }) : store
    await writer.put("rec-1", record(1))
    const before = fs.readFileSync(join(friendsPath, "rec-1.json"), "utf8")
    expect(Object.hasOwn(JSON.parse(before), "_sync")).toBe(mode === "shared")
    patch(fs.promises, { rename: async () => { throw failure("EIO") } })
    patch(fs, { fsyncSync: () => { throw failure("EPERM") } })
    await expect(writer.put("rec-1", record(2))).rejects.toMatchObject({ code: "EIO" })
    expect(fs.readFileSync(join(friendsPath, "rec-1.json"), "utf8")).toBe(before)
    expect((await store.get("rec-1"))?.totalTokens).toBe(1)
    expect(readdirSync(friendsPath)).toEqual(["rec-1.json"])
  })

  it("reports why a grant or a mission wasn't saved when its clean-up fails too", async () => {
    const grants = new FileGrantStore(join(root, "_grants"))
    const missions = new FileMissionStore(join(root, "_missions"))
    patch(fs.promises, { rename: async () => { throw failure("EIO") }, rm: async () => { throw failure("EBUSY") } })
    await expect(grants.put("grant-1", { id: "grant-1", scope: "identity" } as ShareGrant)).rejects.toMatchObject({ code: "EIO" })
    await expect(missions.put("mission-1", { id: "mission-1", missionKey: "trip" } as MissionRecord)).rejects.toMatchObject({ code: "EIO" })
  })

  it("reports a clean-up that fails after the save", async () => {
    patch(fs.promises, { rm: async () => { throw failure("EBUSY") } })
    await expect(store.put("rec-1", record(1))).rejects.toMatchObject({ code: "EBUSY" })
  })

  // What the real Windows does, for the machines that aren't: a read-only handle can't be flushed, and every mode reads 666.
  it.skipIf(onWindows)("on Windows, flushes a folder through a handle opened for writing and asks no private mode of it", async () => {
    const { openSync, fsyncSync, closeSync } = fs
    const writable = new Set<number>()
    let flushed = 0
    patch(fs, {
      openSync: (file: string, flags: string | number, mode?: number) => {
        const fd = openSync(file, flags === "r+" ? "r" : flags, mode)
        if (flags === "r+") writable.add(fd)
        return fd
      },
      fsyncSync: (fd: number) => {
        if (!writable.has(fd)) throw failure("EPERM")
        fsyncSync(fd)
        flushed += 1
      },
      closeSync: (fd: number) => {
        writable.delete(fd)
        closeSync(fd)
      },
    })
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }))

    await store.put("rec-1", { ...record(1), recordIncarnation: "11111111-1111-4111-8111-111111111111", recordGeneration: 0 })
    expect(await claim()).toMatchObject({ ok: true, status: "linked" })
    chmodSync(join(friendsPath, claims), 0o777)
    for (const entry of readdirSync(join(friendsPath, claims))) chmodSync(join(friendsPath, claims, entry), 0o666)
    expect(await claim()).toMatchObject({ ok: true, status: "already_claimed" })
    expect(flushed).toBeGreaterThan(3)
    expect(writable.size).toBe(0)
  })
})
