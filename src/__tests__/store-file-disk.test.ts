import fs, { chmodSync, mkdtempSync, readdirSync, rmSync } from "fs"
import { syncBuiltinESMExports } from "module"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { FileFriendStore, FileGrantStore, FileLivingStore, FileMissionStore, perceive, replaceRoster, unlinkExternalId } from "../index"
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

  /** Three people with an address each, and one more address each that only a claim holds. */
  async function threePeople(): Promise<void> {
    for (const id of ["rec-1", "rec-2", "rec-3"]) {
      await store.put(id, { ...record(0), id, name: `Person ${id}`, externalIds: [{ ...externalId, externalId: `${id}-own` }] })
      await store.claimExternalId({ externalId: { ...externalId, externalId: `${id}-claimed` }, target: { kind: "link", friendId: id } })
      await store.put(id, { ...(await store.get(id))!, externalIds: [] })
    }
  }

  /** How often each file is opened from now on. */
  function countOpens(): () => number[] {
    const opened = new Map<string, number>()
    const { open } = fs.promises
    patch(fs.promises, { open: (file: string, ...rest: []) => {
      opened.set(file, (opened.get(file) ?? 0) + 1)
      return open(file, ...rest)
    } })
    return () => [...opened.values()]
  }

  it("reads each claim once to list everyone or find one of them", async () => {
    await threePeople()
    const opened = countOpens()
    expect((await store.listAll()).map((friend) => friend.externalIds.map((e) => e.externalId))).toEqual([["rec-1-claimed"], ["rec-2-claimed"], ["rec-3-claimed"]])
    expect(opened()).toEqual([1, 1, 1, 1, 1, 1])
    expect((await store.findByExternalId("local", "rec-2-claimed"))?.id).toBe("rec-2")
    expect((await store.get("PERSON REC-3"))?.id).toBe("rec-3")
    expect(Math.max(...opened())).toBeLessThanOrEqual(4)
  })

  it.each([
    ["listing everyone", () => store.listAll()],
    ["finding an address", () => store.findByExternalId("local", "rec-2-claimed")],
    ["finding a name", () => store.get("PERSON REC-2")],
  ])("never gives a friend back an address that is unlinked while %s", async (_, look) => {
    await threePeople()
    const { open } = fs.promises
    let unlinked: unknown
    patch(fs.promises, { open: async (file: string, ...rest: []) => {
      if (file.endsWith("rec-2.json") && !unlinked) {
        unlinked = true
        unlinked = await unlinkExternalId(store, "rec-2", { provider: "local", externalId: "rec-2-claimed" })
      }
      return open(file, ...rest)
    } })
    const found = [await look()].flat().find((friend) => friend?.id === "rec-2")
    expect(unlinked).toMatchObject({ ok: true })
    expect(found?.externalIds ?? []).toEqual([])
  })

  it("reads each record and claim once for a picture of a room, and again for the next one", async () => {
    const living = new FileLivingStore(friendsPath)
    await replaceRoster(living, "room", ["rec-1-claimed", "rec-2-claimed", "nobody"].map((id) => ({ provider: "local", externalId: id })))
    await threePeople()
    const opened = countOpens()
    const here = async () => {
      const picture = await perceive(store, living, { room: "room" })
      return picture.ok && picture.members.map((member) => member.name)
    }
    expect(await here()).toEqual(["Person rec-1", "Person rec-2", "nobody"])
    expect(opened()).toEqual([1, 1, 1, 1, 1, 1])
    await store.put("rec-1", { ...(await store.get("rec-1"))!, name: "Jordan" })
    expect(await here()).toEqual(["Jordan", "Person rec-2", "nobody"])
  })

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

  it("reports why a save failed when its clean-up fails too, and keeps the saved record", async () => {
    await store.put("rec-1", record(1))
    patch(fs.promises, { rename: async () => { throw failure("EIO") } })
    patch(fs, { fsyncSync: () => { throw failure("EPERM") } })
    await expect(store.put("rec-1", record(2))).rejects.toMatchObject({ code: "EIO" })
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
