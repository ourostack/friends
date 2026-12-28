import { describe, it, expect, afterEach } from "vitest"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, rmdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { FileFriendStore, FriendResolver, accumulateFriendTokens, findFriendByDid, setFriendAccess, unlinkExternalId } from "../index"
import type { FriendRecord } from "../index"
import { shortHash } from "../living/join"

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "friends-store-"))
}

function makeRecord(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "rec-1",
    name: "Jordan",
    role: "friend",
    trustLevel: "friend",
    connections: [],
    externalIds: [{ provider: "aad", externalId: "aad-1", tenantId: "t1", linkedAt: "2026-01-01T00:00:00.000Z" }],
    tenantMemberships: ["t1"],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    schemaVersion: 1,
    ...overrides,
  }
}

describe("FileFriendStore", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function store(shared = false): { store: FileFriendStore; friendsPath: string } {
    const dir = freshDir()
    dirs.push(dir)
    const friendsPath = join(dir, "friends")
    return { store: new FileFriendStore(friendsPath, shared ? { sharedRecords: 1, maxSyncBytes: 16_384 } : undefined), friendsPath }
  }

  it("creates the friends directory on construction", () => {
    const { friendsPath } = store()
    // mkdirSync(recursive) means a subsequent read works without throwing.
    expect(() => readFileSync(join(friendsPath, "nope.json"))).toThrow()
  })

  it("round-trips a record by id (put → get)", async () => {
    const { store: s } = store()
    await s.put("rec-1", makeRecord())
    const got = await s.get("rec-1")
    expect(got?.id).toBe("rec-1")
    expect(got?.name).toBe("Jordan")
  })

  it("resolves the raw post-merge fixture before lookup, in either order, and compacts it on write", async () => {
    const { store: s, friendsPath } = store(true)
    const file = join(friendsPath, "pat.json")
    const rows = readFileSync(join(__dirname, "../../fixtures/golden/merged-friend.jsonl"), "utf8").trim().split("\n")
    for (const text of [rows.join("\n"), [...rows].reverse().join("\r\n"), [...rows, ...rows].join("\n")]) {
      writeFileSync(file, text)
      expect(await s.findByExternalId("github", "old")).toBeNull()
      const pat = (await s.get("Pat"))!
      expect(pat).toMatchObject({ id: "pat", trustLevel: "stranger", role: "stranger", admissionState: "revoked", initiativePolicy: "none", externalIds: [], totalTokens: 18, recordGeneration: 2 })
      expect(pat.notes).toEqual({ drink: { value: "tea", savedAt: "2026-12-20T16:01:00.000Z" }, game: { value: "chess", savedAt: "2026-12-20T16:02:00.000Z" } })
      expect(pat).not.toHaveProperty("_sync")
      expect(await s.listAll()).toEqual([pat])
      await s.put("pat", pat, { expectedGeneration: 2 })
      const compact = readFileSync(file, "utf8")
      expect(JSON.parse(compact).recordGeneration).toBe(3)
      expect(compact).not.toContain('"old"')
      writeFileSync(file, `${compact}${text}`)
      expect(await s.get("pat")).toEqual({ ...pat, recordGeneration: 3 })
    }
  })

  it("keeps a retired DID found only on the older snapshot through compaction and replay", async () => {
    const { store: s, friendsPath } = store(true)
    const file = join(friendsPath, "pat.json")
    const [older, newer] = readFileSync(join(__dirname, "../../fixtures/golden/merged-friend.jsonl"), "utf8").trim().split("\n")
    const retiredDids = { "did:old": "did:next" }
    const retired = JSON.stringify({ ...JSON.parse(older), retiredDids })
    for (const lines of [[retired, newer], [newer, retired, newer]]) {
      writeFileSync(file, lines.join("\n"))
      const pat = (await s.get("pat"))!
      expect(pat.retiredDids).toEqual(retiredDids)
      expect(await s.findByExternalId("a2a-agent", "did:old")).toBeNull()
      await s.put("pat", { ...pat, name: "Patricia" }, { expectedGeneration: pat.recordGeneration })
      const compact = readFileSync(file, "utf8")
      expect(JSON.parse(compact).retiredDids).toEqual(retiredDids)
      writeFileSync(file, compact + newer)
      expect((await new FileFriendStore(friendsPath).get("pat"))?.retiredDids).toEqual(retiredDids)
    }
    const next = JSON.stringify({ ...JSON.parse(newer), retiredDids: { "did:next": "did:current" } })
    writeFileSync(file, `${next}\n${retired}`)
    expect((await s.get("pat"))?.retiredDids).toEqual({ "did:old": "did:next", "did:next": "did:current" })
    const cycle = JSON.stringify({ ...JSON.parse(newer), retiredDids: { "did:next": "did:old" } })
    for (const text of [`${retired}\n${cycle}`, `${cycle}\n${retired}`]) {
      writeFileSync(file, text)
      await expect(s.get("pat")).rejects.toThrow(/cycle/)
      await expect(s.put("pat", makeRecord({ id: "pat" }))).rejects.toThrow(/cycle/)
      expect(readFileSync(file, "utf8")).toBe(text)
    }
    const conflict = JSON.stringify({ ...JSON.parse(newer), retiredDids: { "did:old": "did:other" } })
    for (const lines of [[retired, conflict], [conflict, retired]]) {
      writeFileSync(file, lines.join("\n"))
      await expect(s.get("pat")).rejects.toThrow(/retired DID/)
      expect(readFileSync(file, "utf8")).toBe(lines.join("\n"))
    }
    writeFileSync(file, JSON.stringify({ ...JSON.parse(older), retiredDids: { "did:old": "did:old" } }))
    await expect(new FriendResolver(s, { provider: "github", externalId: "other", displayName: "Other", channel: "cli" }).resolve()).rejects.toThrow(/unresolved/)
  })

  it("does not lose a legacy retirement when a caller omits history or supplies an older copy", async () => {
    const { store: s, friendsPath } = store()
    const file = join(friendsPath, "rec-1.json")
    const retiredDids = { "did:old": "did:next" }
    writeFileSync(file, JSON.stringify({ ...makeRecord(), retiredDids }, null, 2))
    await s.put("rec-1", makeRecord({ name: "Pat" }))
    expect(JSON.parse(readFileSync(file, "utf8")).retiredDids).toEqual(retiredDids)
    await s.put("rec-1", { ...makeRecord(), retiredDids: { "did:next": "did:now" } })
    expect((await s.get("rec-1"))?.retiredDids).toEqual({ ...retiredDids, "did:next": "did:now" })
    for (const malformed of [[], null, { "did:old": 3 }, { "did:old": "" }]) {
      writeFileSync(file, JSON.stringify({ ...makeRecord(), retiredDids: malformed }))
      await expect(s.get("rec-1")).rejects.toThrow(/retired DID/)
      await expect(s.put("rec-1", makeRecord())).rejects.toThrow(/retired DID/)
    }
  })

  it.each([
    { "did:c": " did:c " },
    { " did:a": "did:b" },
    { "did:b": "did:a" },
    { "did:b": "did:c", "did:c": "did:a" },
  ])("rejects padded and cyclic retirements before writing: %j", async (retiredDids) => {
    const { store: s, friendsPath } = store(true)
    const file = join(friendsPath, "rec-1.json")
    await s.put("rec-1", makeRecord({ retiredDids: { "did:a": "did:b" } }))
    const before = readFileSync(file, "utf8")
    await expect(s.put("rec-1", makeRecord({ retiredDids }))).rejects.toThrow(/retired DID/)
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("rejects duplicate fields from a legacy union instead of accepting the last trust or note", async () => {
    const { store: s, friendsPath } = store()
    const file = join(friendsPath, "rec-1.json")
    for (const text of [
      '{\n  "id":"rec-1",\n  "trustLevel":"stranger",\n  "trustLevel":"family"\n}',
      '{"id":"rec-1","notes":{"key":{"value":"one"},"k\\u0065y":{"value":"two"}}}',
    ]) {
      writeFileSync(file, text)
      await expect(s.get("rec-1")).rejects.toThrow(/duplicate/)
      await expect(s.put("rec-1", makeRecord())).rejects.toThrow(/duplicate/)
      expect(readFileSync(file, "utf8")).toBe(text)
    }
  })

  it("isolates a refused file without hiding a disputed name, DID or handle, including from creation", async () => {
    const { store: s, friendsPath } = store()
    const file = join(friendsPath, "other.json")
    const existing = makeRecord({ id: "other", name: "Jo", externalIds: [], trustLevel: "stranger", recordGeneration: 0 })
    const _sync = { v: 1, copies: { base: { writes: 0, tokens: 0, familiarity: 0 } }, versions: {}, uses: {} }
    const left = { ...existing, recordIncarnation: "one", _sync }
    const right = { ...existing, recordIncarnation: "two", _sync }
    const write = (other: object) => writeFileSync(file, `${JSON.stringify(left)}\n${JSON.stringify({ ...right, ...other })}\n`)
    await s.put("rec-1", makeRecord({ trustLevel: "family", kind: "agent", agentMeta: {
      bundleName: "Jordan", identity: { did: "did:jordan" }, familiarity: 0, sharedMissions: [], outcomes: [],
    } }))
    write({})
    await expect(s.get("other")).rejects.toThrow()
    expect((await s.listAll()).map((r) => r.id)).toEqual(["rec-1"])
    expect((await s.get("Jordan"))?.id).toEqual("rec-1")
    expect((await findFriendByDid(s, "did:jordan"))?.id).toBe("rec-1")
    expect((await s.findByExternalId("aad", "aad-1", "t1"))?.id).toBe("rec-1")
    write({ name: "JORDAN", externalIds: makeRecord().externalIds, kind: "agent", agentMeta: { bundleName: "Jo", identity: { did: "did:pat" } } })
    await expect(s.get("Jordan")).rejects.toThrow(/unresolved/)
    await expect(s.findByExternalId("aad", "aad-1", "t1")).rejects.toThrow(/unresolved/)
    await expect(findFriendByDid(s, "did:pat")).rejects.toThrow(/unresolved/)
    await expect(s.claimExternalId({ target: { kind: "link", friendId: "rec-1" }, externalId: makeRecord().externalIds[0] })).rejects.toThrow(/unresolved/)
    await expect(new FriendResolver(s, { provider: "aad", externalId: "aad-1", tenantId: "t1", displayName: "Jordan", channel: "teams" }).resolve()).rejects.toThrow(/unresolved/)
    expect(await s.findByExternalId("aad", "aad-1", "t2")).toBeNull()
    write({ _sync: { v: 2 } })
    await expect(s.findByExternalId("aad", "aad-1")).rejects.toThrow(/unresolved/)
    writeFileSync(file, '{"_sync":')
    expect((await s.listAll()).map((r) => r.id)).toEqual(["rec-1"])
    expect((await s.get("rec-1"))?.id).toBe("rec-1")
    await expect(s.findByExternalId("aad", "aad-1")).rejects.toThrow(/unresolved/)
    await expect(s.get("Jordan")).rejects.toThrow(/unresolved/)
  })

  it("keeps unrelated ordinary lookups available across indented Git conflicts without choosing a side", async () => {
    const { store: s, friendsPath } = store()
    await s.put("rec-1", makeRecord({ trustLevel: "family" }))
    const file = join(friendsPath, "other.json")
    const version = (name: string, externalId: string) => {
      const source = join(friendsPath, `${name}.input`)
      const record = makeRecord({
        id: "other", name, trustLevel: "stranger", externalIds: [{ ...makeRecord().externalIds[0], externalId }],
        notes: { drink: { value: name, savedAt: makeRecord().createdAt } },
      })
      writeFileSync(source, JSON.stringify(record, null, 2) + "\n")
      return source
    }
    const one = version("Alex", "left")
    const base = version("Pat", "base")
    const two = version("Morgan", "right")
    for (const diff3 of [false, true]) {
      const result = spawnSync("git", ["merge-file", "--stdout", ...(diff3 ? ["--diff3"] : []), one, base, two], { encoding: "utf8" })
      expect(result.status).toBeGreaterThan(0)
      expect(result.stdout.match(/^<<<<<<< /gm)!.length).toBeGreaterThan(1)
      const text = result.stdout.replace(/\r?\n/g, "\r\n")
      writeFileSync(file, text)
      await expect(s.get("other")).rejects.toThrow(/conflict/)
      expect((await s.listAll()).map((r) => r.id)).toEqual(["rec-1"])
      expect((await s.get("Jordan"))?.id).toBe("rec-1")
      expect((await s.findByExternalId("aad", "aad-1", "t1"))?.id).toBe("rec-1")
      for (const name of diff3 ? ["Alex", "Pat", "Morgan"] : ["Alex", "Morgan"]) await expect(s.get(name)).rejects.toThrow(/unresolved/)
      for (const handle of diff3 ? ["left", "base", "right"] : ["left", "right"]) {
        await expect(s.findByExternalId("aad", handle)).rejects.toThrow(/unresolved/)
      }
      expect(readFileSync(file, "utf8")).toBe(text)
      writeFileSync(file, text.replace('"right"', '"aad-1"'))
      await expect(s.findByExternalId("aad", "aad-1", "t1")).rejects.toThrow(/unresolved/)
      writeFileSync(file, text.replace('"right"', "???"))
      await expect(s.get("Jordan")).rejects.toThrow(/unresolved/)
      writeFileSync(file, text.replace('"name": "Morgan"', '"name": "Jordan", "name": "Morgan"'))
      await expect(s.get("Jordan")).rejects.toThrow(/unresolved/)
    }
    const deleteEdit = [
      "{", '  "id": "other",', '  "name": "Alex",', '  "externalIds": [',
      "<<<<<<< HEAD", "=======", '    {"provider":"github","externalId":"disputed"}', ">>>>>>> topic",
      "  ]", "}",
    ].join("\n")
    writeFileSync(file, deleteEdit)
    expect((await s.get("Jordan"))?.id).toBe("rec-1")
    await expect(s.findByExternalId("github", "disputed")).rejects.toThrow(/unresolved/)
    writeFileSync(file, deleteEdit.replace("=======", ">>>>>>> early"))
    await expect(s.get("Jordan")).rejects.toThrow(/unresolved/)
  })

  it("uses every readable Git conflict side only to rule out unrelated matches, including the diff3 base", async () => {
    const { store: s, friendsPath } = store()
    await s.put("rec-1", makeRecord({ trustLevel: "family" }))
    const file = join(friendsPath, "pat.json")
    const [left, right] = readFileSync(join(__dirname, "../../fixtures/golden/merged-friend.jsonl"), "utf8").trim().split("\n")
    const base = JSON.stringify({ ...JSON.parse(left), name: "Before", externalIds: [{ provider: "github", externalId: "base", linkedAt: makeRecord().createdAt }] })
    for (const lines of [
      ["<<<<<<< HEAD", left, "=======", right, ">>>>>>> topic"],
      ["<<<<<<< topic", right, "||||||| base", base, "=======", left, ">>>>>>> HEAD"],
      [left, "<<<<<<< HEAD", right, "=======", left, ">>>>>>> topic", right],
      ["<<<<<<< HEAD", left, right, "=======", left, ">>>>>>> topic"],
    ]) {
      const text = lines.join("\r\n") + "\r\n"
      writeFileSync(file, text)
      await expect(s.get("pat")).rejects.toThrow()
      expect((await s.listAll()).map((record) => record.id)).toEqual(["rec-1"])
      expect((await s.get("Jordan"))?.id).toBe("rec-1")
      expect((await s.findByExternalId("aad", "aad-1"))?.id).toBe("rec-1")
      await expect(s.findByExternalId("github", "old")).rejects.toThrow(/unresolved/)
      if (lines.includes(base)) {
        await expect(s.get("Before")).rejects.toThrow(/unresolved/)
        await expect(s.findByExternalId("github", "base")).rejects.toThrow(/unresolved/)
      }
      expect(readFileSync(file, "utf8")).toBe(text)
    }
    for (const lines of [
      ["<<<<<<< HEAD", left, "=======", "broken", ">>>>>>> topic"],
      ["<<<<<<< HEAD", left, "=======", right],
      ["<<<<<<< HEAD", left, "unexpected", "=======", right, ">>>>>>> topic"],
      ["<<<<<<< HEAD", left, "=======", ">>>>>>> topic"],
      ["<<<<<<< HEAD", left, "=======", JSON.stringify({ ...JSON.parse(right), externalIds: [{}] }), ">>>>>>> topic"],
      ["<<<<<<< HEAD", left, "=======", JSON.stringify({ ...JSON.parse(right), kind: "agent", agentMeta: { identity: { did: "did:unknown" } } }), ">>>>>>> topic"],
      ["<<<<<<< HEAD", "not a snapshot", "=======", "unknown", ">>>>>>> topic"],
    ]) {
      writeFileSync(file, lines.join("\n"))
      await expect(s.findByExternalId("aad", "aad-1")).rejects.toThrow(/unresolved/)
      await expect(s.get("Jordan")).rejects.toThrow(/unresolved/)
      expect((await s.get("rec-1"))?.id).toBe("rec-1")
    }
  })

  it("keeps a fresh sender separate after an unlink and refuses to relink the old record through create", async () => {
    const { store: s } = store(true)
    const sender = new FriendResolver(s, { provider: "github", externalId: "old", displayName: "New sender", channel: "cli" })
    const handle = { provider: "github" as const, externalId: "old", linkedAt: makeRecord().createdAt }
    await s.put("rec-1", makeRecord({ trustLevel: "family", externalIds: [handle] }))
    await unlinkExternalId(s, "rec-1", handle)
    await expect(s.claimExternalId({ target: { kind: "create", record: { id: "rec-1", name: "Jordan" } }, externalId: handle })).rejects.toThrow(/unlinked/)
    const { friend } = await sender.resolve()
    expect(friend.id).not.toBe("rec-1")
    expect(friend.trustLevel).toBe("stranger")
    expect((await s.get("rec-1"))?.externalIds).toEqual([])
  })

  it("allows a revocation and an unlink when an over-budget record gets its handle from a pending claim", async () => {
    const { store: s, friendsPath } = store(true)
    const file = join(friendsPath, "rec-1.json")
    const handle = makeRecord().externalIds[0]
    await s.put("rec-1", makeRecord({ admissionState: "active", externalIds: [] }))
    const baseline = readFileSync(file, "utf8")
    await s.claimExternalId({ target: { kind: "link", friendId: "rec-1" }, externalId: handle })
    const linked = readFileSync(file, "utf8")
    for (const action of ["revoke", "unlink"]) {
      // Simulate a journal made durable before the corresponding record was written.
      writeFileSync(file, baseline)
      const limited = new FileFriendStore(friendsPath, { sharedRecords: 1, maxSyncBytes: 1 })
      expect((await limited.get("rec-1"))?.externalIds).toEqual([handle])
      if (action === "revoke") {
        await setFriendAccess(limited, "rec-1", { admissionState: "revoked" })
        expect((await limited.get("rec-1"))?.admissionState).toBe("revoked")
      } else {
        expect(await unlinkExternalId(limited, "rec-1", handle)).toMatchObject({ status: "unlinked" })
        writeFileSync(file, linked + readFileSync(file, "utf8"))
        expect(await limited.findByExternalId("aad", "aad-1")).toBeNull()
      }
    }
  })

  it("bounds writer and usage history without evicting a counted turn or changing the file on refusal", async () => {
    const { store: s, friendsPath } = store(true)
    expect(() => new FileFriendStore(friendsPath, { sharedRecords: 1, maxSyncBytes: 0 })).toThrow(/budget/)
    const file = join(friendsPath, "rec-1.json")
    await s.put("rec-1", makeRecord())
    const usage = { input_tokens: 1, output_tokens: 5, reasoning_tokens: 0, total_tokens: 6, usageId: "one" }
    await accumulateFriendTokens(s, "rec-1", usage)
    const before = readFileSync(file, "utf8")
    const bytes = Buffer.byteLength(JSON.stringify(JSON.parse(before)._sync))
    const reopen = () => new FileFriendStore(friendsPath, { sharedRecords: 1, maxSyncBytes: bytes })
    await expect(accumulateFriendTokens(reopen(), "rec-1", { ...usage, usageId: "two" })).rejects.toThrow(/metadata/)
    await expect(reopen().put("rec-1", makeRecord())).rejects.toThrow(/metadata/)
    await expect(reopen().put("rec-1", {
      ...(await s.get("rec-1"))!, admissionState: "revoked",
      delegationGrant: { scope: "principal_commands", grantedAt: makeRecord().createdAt, source: "synthetic" },
    })).rejects.toThrow(/metadata/)
    expect(await accumulateFriendTokens(reopen(), "rec-1", usage)).toBe(false)
    expect(readFileSync(file, "utf8")).toBe(before)
    const ordinary = new FileFriendStore(friendsPath)
    const externalId = makeRecord().externalIds[0]
    await expect(ordinary.releaseExternalId("rec-1", externalId)).rejects.toThrow(/shared/)
    await expect(ordinary.claimExternalId({ target: { kind: "link", friendId: "rec-1" }, externalId: { ...externalId, externalId: "new" } })).rejects.toThrow(/shared/)
    await expect(reopen().claimExternalId({ target: { kind: "link", friendId: "rec-1" }, externalId: { ...externalId, externalId: "new" } })).rejects.toThrow(/metadata/)
    expect((await ordinary.get("rec-1"))?.externalIds).toHaveLength(1)
    await ordinary.put("legacy", makeRecord({ id: "legacy", externalIds: [] }))
    await expect(accumulateFriendTokens(ordinary, "legacy", usage)).rejects.toThrow(/usageId/)
    expect((await ordinary.get("legacy"))?.totalTokens).toBe(0)
  })

  it("preserves both conflicting notes even if their disambiguating key already names a third note", async () => {
    const { store: s, friendsPath } = store(true)
    const file = join(friendsPath, "rec-1.json")
    const grant = { scope: "principal_commands" as const, grantedAt: "2026-12-20T16:00:00.000Z", source: "synthetic" }
    const original = makeRecord({ trustLevel: "family", delegationGrant: grant })
    await s.put(original.id, original)
    const baseline = readFileSync(file, "utf8")
    const tea = { value: "tea", savedAt: original.createdAt }
    const chess = { ...tea, value: "chess" }
    const other = { ...tea, value: "maps" }
    const existingKey = `likes (${shortHash(JSON.stringify(tea))})`
    await s.put(original.id, { ...original, notes: { likes: tea } })
    const left = readFileSync(file, "utf8")
    writeFileSync(file, baseline)
    await s.put(original.id, { ...original, notes: { likes: chess, [existingKey]: other } })
    const union = left + readFileSync(file, "utf8")
    writeFileSync(file, union)
    const record = (await s.get(original.id))!
    expect(record.delegationGrant).toEqual(grant)
    expect(record.notes[existingKey]).toEqual(other)
    expect(Object.values(record.notes).map((n) => n.value).sort()).toEqual(["chess", "maps", "tea"])
    await s.put(original.id, record)
    writeFileSync(file, readFileSync(file, "utf8") + union)
    expect((await s.get(original.id))?.notes).toEqual(record.notes)
  })

  it("never reuses the clock of a restored folder, even with the original store still open", async () => {
    const { store: s, friendsPath } = store(true)
    const file = join(friendsPath, "rec-1.json")
    await s.put("rec-1", makeRecord({ totalTokens: 5 }))
    const baseline = readFileSync(file, "utf8")
    await s.put("rec-1", makeRecord({ totalTokens: 8, trustLevel: "family" }))
    const left = readFileSync(file, "utf8")
    const stale = (await s.get("rec-1"))!
    writeFileSync(file, baseline)
    await s.put("rec-1", makeRecord({ totalTokens: 9, trustLevel: "stranger" }))
    const right = readFileSync(file, "utf8")
    for (const text of [left + right, right + left]) {
      writeFileSync(file, text)
      expect(await s.get("rec-1")).toMatchObject({ totalTokens: 12, trustLevel: "stranger", recordGeneration: 2 })
      await expect(s.put("rec-1", stale, { expectedGeneration: stale.recordGeneration })).rejects.toMatchObject({ code: "stale_record" })
    }
    const conflict = left.replace('"trustLevel":"family"', '"trustLevel":"stranger"')
    for (const text of [left + conflict, conflict + left]) {
      writeFileSync(file, text)
      await expect(s.get("rec-1")).rejects.toThrow(/clock/)
      await expect(s.put("rec-1", stale, { expectedGeneration: stale.recordGeneration })).rejects.toThrow(/clock/)
    }
  })

  it("refuses to merge another incarnation, unsupported sync data or malformed authority", async () => {
    const { store: s, friendsPath } = store(true)
    const file = join(friendsPath, "rec-1.json")
    await s.put("rec-1", makeRecord())
    const first = readFileSync(file, "utf8")
    await s.delete("rec-1")
    await s.put("rec-1", makeRecord())
    await s.put("rec-1", makeRecord({ name: "Different Jordan" }))
    const second = readFileSync(file, "utf8")
    const raw = JSON.parse(first)
    const snapshot = (change: object) => JSON.stringify({ ...raw, ...change })
    const state = (change: object) => snapshot({ _sync: { ...raw._sync, ...change } })
    const digest = "a".repeat(32)
    for (const text of [
      first + second, first + "{}", state({ v: 2 }), first + snapshot({ trustLevel: "unknown" }),
      snapshot({ id: "other" }), state({ versions: { unexpected: {} } }),
      state({ versions: { [digest]: { a: 1 } } }), state({ uses: { [digest]: "3" } }),
      state({ unlinked: {} }), state({ copies: { base: { writes: -1 } } }),
      snapshot({ recordGeneration: 3 }),
      first + snapshot({ recordGeneration: 1, _sync: { ...raw._sync, copies: { a: { writes: 1, tokens: 1, familiarity: 0 }, base: { writes: 0, tokens: 2, familiarity: 0 } } } }),
    ]) {
      writeFileSync(file, text)
      await expect(s.get("rec-1")).rejects.toThrow()
      await expect(s.put("rec-1", makeRecord())).rejects.toThrow()
    }
  })

  it("round-trips a principal delegation grant", async () => {
    const { store: s } = store()
    const grant = { scope: "principal_commands" as const, grantedAt: "2026-10-02T00:00:00.000Z", source: "owner stated" }
    await s.put("rec-1", makeRecord({ delegationGrant: grant }))
    expect((await s.get("rec-1"))?.delegationGrant).toEqual(grant)
    await s.put("rec-2", makeRecord({ id: "rec-2" }))
    expect(Object.hasOwn((await s.get("rec-2"))!, "delegationGrant")).toBe(false)
  })

  it.each([
    ["wrong scope", { scope: "everything", grantedAt: "2026-10-02T00:00:00.000Z", source: "x" }],
    ["bad time", { scope: "principal_commands", grantedAt: "yesterday", source: "x" }],
    ["empty source", { scope: "principal_commands", grantedAt: "2026-10-02T00:00:00.000Z", source: "  " }],
    ["extra key", { scope: "principal_commands", grantedAt: "2026-10-02T00:00:00.000Z", source: "x", allTools: true }],
    ["not an object", "yes"],
    ["an array", []],
  ])("drops a malformed delegation grant (%s) on read", async (_label, grant) => {
    const { store: s, friendsPath } = store()
    writeFileSync(join(friendsPath, "g.json"), JSON.stringify({ ...makeRecord({ id: "g" }), delegationGrant: grant }))
    expect(Object.hasOwn((await s.get("g"))!, "delegationGrant")).toBe(false)
  })

  it("returns null for a missing id", async () => {
    const { store: s } = store()
    expect(await s.get("missing")).toBeNull()
  })

  it("findByExternalId resolves on provider + externalId", async () => {
    const { store: s } = store()
    await s.put("rec-1", makeRecord())
    const found = await s.findByExternalId("aad", "aad-1")
    expect(found?.id).toBe("rec-1")
  })

  it("findByExternalId honors the optional tenantId filter", async () => {
    const { store: s } = store()
    await s.put("rec-1", makeRecord())
    expect(await s.findByExternalId("aad", "aad-1", "t1")).not.toBeNull()
    expect(await s.findByExternalId("aad", "aad-1", "wrong-tenant")).toBeNull()
  })

  it("findByExternalId returns null when no record matches", async () => {
    const { store: s } = store()
    await s.put("rec-1", makeRecord())
    expect(await s.findByExternalId("aad", "nobody")).toBeNull()
  })

  it("findByExternalId returns null when the directory is empty", async () => {
    const { store: s } = store()
    expect(await s.findByExternalId("aad", "aad-1")).toBeNull()
  })

  it("hasAnyFriends reflects directory contents", async () => {
    const { store: s } = store()
    expect(await s.hasAnyFriends()).toBe(false)
    await s.put("rec-1", makeRecord())
    expect(await s.hasAnyFriends()).toBe(true)
  })

  it("listAll returns every persisted record", async () => {
    const { store: s } = store()
    await s.put("rec-1", makeRecord({ id: "rec-1", externalIds: [] }))
    await s.put("rec-2", makeRecord({ id: "rec-2", name: "Sam", externalIds: [] }))
    const all = await s.listAll()
    expect(all.map((r) => r.id).sort()).toEqual(["rec-1", "rec-2"])
  })

  it("listAll returns an empty array for an empty store", async () => {
    const { store: s } = store()
    expect(await s.listAll()).toEqual([])
  })

  it("delete removes a record and is idempotent", async () => {
    const { store: s } = store()
    await s.put("rec-1", makeRecord())
    await s.delete("rec-1")
    expect(await s.get("rec-1")).toBeNull()
    // Deleting again must not throw (ENOENT swallowed).
    await expect(s.delete("rec-1")).resolves.toBeUndefined()
  })

  it("normalizes legacy records: bad trust level → friend, missing arrays → []", async () => {
    const { store: s, friendsPath } = store()
    // Write a raw, partially-malformed record straight to disk.
    writeFileSync(
      join(friendsPath, "legacy.json"),
      JSON.stringify({
        id: "legacy",
        name: "Legacy",
        trustLevel: "bogus",
        // externalIds / tenantMemberships / toolPreferences / notes all absent
      }),
    )
    const got = await s.get("legacy")
    expect(got?.trustLevel).toBe("friend")
    expect(got?.role).toBe("friend")
    expect(got?.externalIds).toEqual([])
    expect(got?.tenantMemberships).toEqual([])
    expect(got?.toolPreferences).toEqual({})
    expect(got?.notes).toEqual({})
    expect(got?.kind).toBe("human")
    expect(got?.totalTokens).toBe(0)
    expect(got?.schemaVersion).toBe(1)
  })

  it("filters malformed connection entries during normalize", async () => {
    const { store: s, friendsPath } = store()
    writeFileSync(
      join(friendsPath, "conns.json"),
      JSON.stringify({
        id: "conns",
        name: "Conns",
        connections: [
          { name: "Real", relationship: "teammate" },
          { name: "NoRel" },
          "garbage",
          null,
        ],
      }),
    )
    const got = await s.get("conns")
    expect(got?.connections).toEqual([{ name: "Real", relationship: "teammate" }])
  })

  it("normalizes agent records and drops agentMeta without a bundleName", async () => {
    const { store: s, friendsPath } = store()
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: {
          bundleName: "bot-bundle",
          familiarity: 3,
          sharedMissions: ["m1"],
          outcomes: [],
          a2a: { agentId: "a-1", cardUrl: "https://card" },
        },
      }),
    )
    const got = await s.get("agent")
    expect(got?.kind).toBe("agent")
    expect(got?.agentMeta?.bundleName).toBe("bot-bundle")
    expect(got?.agentMeta?.familiarity).toBe(3)
    expect(got?.agentMeta?.a2a).toEqual({ agentId: "a-1", cardUrl: "https://card" })

    // Agent record with malformed agentMeta → agentMeta undefined.
    writeFileSync(
      join(friendsPath, "agent2.json"),
      JSON.stringify({ id: "agent2", name: "Bot2", kind: "agent", agentMeta: { familiarity: 1 } }),
    )
    const got2 = await s.get("agent2")
    expect(got2?.kind).toBe("agent")
    expect(got2?.agentMeta).toBeUndefined()
  })

  it("defaults malformed agentMeta fields and drops an empty a2a block", async () => {
    const { store: s, friendsPath } = store()
    // bundleName present, but familiarity/sharedMissions/outcomes are wrong-typed
    // and a2a has no usable string fields → a2a omitted, others defaulted.
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: {
          bundleName: "b",
          familiarity: "not-a-number",
          sharedMissions: "nope",
          outcomes: "nope",
          a2a: { cardUrl: 123, endpointUrl: null },
        },
      }),
    )
    const got = await s.get("agent")
    expect(got?.agentMeta).toEqual({
      bundleName: "b",
      familiarity: 0,
      sharedMissions: [],
      outcomes: [],
    })
    expect(got?.agentMeta?.a2a).toBeUndefined()
  })

  it("keeps only the well-typed a2a fields (endpointUrl/agentId/protocolVersion)", async () => {
    const { store: s, friendsPath } = store()
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: {
          bundleName: "b",
          a2a: { endpointUrl: "https://ep", agentId: "a-9", protocolVersion: "1.0", cardUrl: 5 },
        },
      }),
    )
    const got = await s.get("agent")
    expect(got?.agentMeta?.a2a).toEqual({
      endpointUrl: "https://ep",
      agentId: "a-9",
      protocolVersion: "1.0",
    })
  })

  it("preserves a well-formed TOP-LEVEL mailbox on round-trip (put → reload)", async () => {
    const { store: s } = store()
    await s.put(
      "rec-1",
      makeRecord({
        id: "rec-1",
        kind: "agent",
        externalIds: [{ provider: "a2a-agent", externalId: "peer-mbx", linkedAt: "2026-01-01T00:00:00.000Z" }],
        agentMeta: {
          bundleName: "b",
          familiarity: 0,
          sharedMissions: [],
          outcomes: [],
          a2a: { agentId: "peer-mbx" },
          mailbox: { repo: "/m/mailbox", selfOutboxAgentId: "agent-a" },
        },
      }),
    )
    const reloaded = await s.findByExternalId("a2a-agent", "peer-mbx")
    expect(reloaded?.agentMeta?.mailbox).toEqual({ repo: "/m/mailbox", selfOutboxAgentId: "agent-a" })
    expect(reloaded?.agentMeta?.a2a?.agentId).toBe("peer-mbx")
  })

  // ── NON-NEGOTIABLE backward-compat (phase 8 demote): an alpha.4-shaped record
  // nested `mailbox` under `a2a`. After the un-nest, reading it MUST migrate the
  // mailbox to the new top-level `agentMeta.mailbox`, keep the other a2a coords,
  // hold schemaVersion === 1, and round-trip STABLY (put → reread persists at the
  // top level, no data loss). This proves migrate-on-read. ──
  it("migrates a legacy alpha.4 record (a2a.mailbox nested) to top-level mailbox, schemaVersion stays 1, round-trips", async () => {
    const { store: s, friendsPath } = store()
    // Write a legacy-shaped record DIRECTLY (the current type forbids nesting
    // mailbox under a2a, so we bypass it with raw JSON — exactly an alpha.4 record).
    writeFileSync(
      join(friendsPath, "legacy.json"),
      JSON.stringify({
        id: "legacy",
        name: "LegacyBot",
        kind: "agent",
        trustLevel: "friend",
        externalIds: [{ provider: "a2a-agent", externalId: "peer-legacy", linkedAt: "2026-01-01T00:00:00.000Z" }],
        tenantMemberships: [],
        toolPreferences: {},
        notes: {},
        totalTokens: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        schemaVersion: 1,
        agentMeta: {
          bundleName: "legacy-bundle",
          familiarity: 2,
          sharedMissions: [],
          outcomes: [],
          a2a: {
            agentId: "peer-legacy",
            cardUrl: "https://card.example/agent",
            mailbox: { repo: "/legacy/mailbox", selfOutboxAgentId: "legacy-out" },
          },
        },
      }),
    )

    const loaded = await s.get("legacy")
    // mailbox migrated to the NEW top-level location with the SAME values …
    expect(loaded?.agentMeta?.mailbox).toEqual({ repo: "/legacy/mailbox", selfOutboxAgentId: "legacy-out" })
    // … the other a2a coords are retained …
    expect(loaded?.agentMeta?.a2a?.agentId).toBe("peer-legacy")
    expect(loaded?.agentMeta?.a2a?.cardUrl).toBe("https://card.example/agent")
    // … the nested legacy mailbox is gone from a2a (un-nested) …
    expect((loaded?.agentMeta?.a2a as Record<string, unknown> | undefined)?.mailbox).toBeUndefined()
    // … schemaVersion stays 1.
    expect(loaded?.schemaVersion).toBe(1)

    // Round-trip is STABLE: put the loaded record back, reread → top-level mailbox persists.
    await s.put("legacy", loaded!)
    const again = await s.get("legacy")
    expect(again?.agentMeta?.mailbox).toEqual({ repo: "/legacy/mailbox", selfOutboxAgentId: "legacy-out" })
    expect((again?.agentMeta?.a2a as Record<string, unknown> | undefined)?.mailbox).toBeUndefined()
    expect(again?.schemaVersion).toBe(1)
  })

  it("new shape: top-level mailbox + a2a.relay + a2a.did round-trip and normalize", async () => {
    const { store: s, friendsPath } = store()
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: {
          bundleName: "b",
          a2a: {
            agentId: "a-new",
            did: "did:key:z6MkExample",
            relay: { url: "https://relay.example", handle: "opaque-handle-123" },
          },
          mailbox: { repo: "/m/mailbox", selfOutboxAgentId: "agent-a" },
        },
      }),
    )
    const got = await s.get("agent")
    expect(got?.agentMeta?.mailbox).toEqual({ repo: "/m/mailbox", selfOutboxAgentId: "agent-a" })
    expect(got?.agentMeta?.a2a?.did).toBe("did:key:z6MkExample")
    expect(got?.agentMeta?.a2a?.relay).toEqual({ url: "https://relay.example", handle: "opaque-handle-123" })
    expect(got?.agentMeta?.a2a?.agentId).toBe("a-new")
  })

  it("drops a malformed TOP-LEVEL mailbox (repo non-string) but keeps a2a", async () => {
    const { store: s, friendsPath } = store()
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: {
          bundleName: "b",
          a2a: { agentId: "a-9" },
          mailbox: { repo: 123, selfOutboxAgentId: "agent-a" },
        },
      }),
    )
    const got = await s.get("agent")
    expect(got?.agentMeta?.a2a?.agentId).toBe("a-9")
    expect(got?.agentMeta?.mailbox).toBeUndefined()
  })

  it("drops a top-level mailbox missing selfOutboxAgentId, and a non-object mailbox", async () => {
    const { store: s, friendsPath } = store()
    // repo present (string) but selfOutboxAgentId absent → the second guard fires.
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: { bundleName: "b", a2a: { agentId: "a-1" }, mailbox: { repo: "/m" } },
      }),
    )
    expect((await s.get("agent"))?.agentMeta?.mailbox).toBeUndefined()

    // mailbox is a non-object (string) → the type guard fires; a2a survives.
    writeFileSync(
      join(friendsPath, "agent2.json"),
      JSON.stringify({
        id: "agent2",
        name: "Bot2",
        kind: "agent",
        agentMeta: { bundleName: "b", a2a: { agentId: "a-2" }, mailbox: "not-an-object" },
      }),
    )
    const got2 = await s.get("agent2")
    expect(got2?.agentMeta?.a2a?.agentId).toBe("a-2")
    expect(got2?.agentMeta?.mailbox).toBeUndefined()
  })

  it("drops a malformed a2a.relay (missing handle, url non-string, non-object) but keeps the rest of a2a", async () => {
    const { store: s, friendsPath } = store()
    // url present but handle absent → relay dropped; agentId survives.
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: { bundleName: "b", a2a: { agentId: "a-1", relay: { url: "https://r" } } },
      }),
    )
    const got = await s.get("agent")
    expect(got?.agentMeta?.a2a?.agentId).toBe("a-1")
    expect(got?.agentMeta?.a2a?.relay).toBeUndefined()

    // url non-string → relay dropped.
    writeFileSync(
      join(friendsPath, "agent2.json"),
      JSON.stringify({
        id: "agent2",
        name: "Bot2",
        kind: "agent",
        agentMeta: { bundleName: "b", a2a: { agentId: "a-2", relay: { url: 5, handle: "h" } } },
      }),
    )
    expect((await s.get("agent2"))?.agentMeta?.a2a?.relay).toBeUndefined()

    // relay is a non-object (string) → the type guard fires.
    writeFileSync(
      join(friendsPath, "agent3.json"),
      JSON.stringify({
        id: "agent3",
        name: "Bot3",
        kind: "agent",
        agentMeta: { bundleName: "b", a2a: { agentId: "a-3", relay: "not-an-object" } },
      }),
    )
    const got3 = await s.get("agent3")
    expect(got3?.agentMeta?.a2a?.agentId).toBe("a-3")
    expect(got3?.agentMeta?.a2a?.relay).toBeUndefined()
  })

  it("normalizes a non-object agentMeta on an agent record to undefined", async () => {
    const { store: s, friendsPath } = store()
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({ id: "agent", name: "Bot", kind: "agent", agentMeta: ["array-not-object"] }),
    )
    expect((await s.get("agent"))?.agentMeta).toBeUndefined()
  })

  it("drops a non-object a2a block but keeps the rest of agentMeta", async () => {
    const { store: s, friendsPath } = store()
    writeFileSync(
      join(friendsPath, "agent.json"),
      JSON.stringify({
        id: "agent",
        name: "Bot",
        kind: "agent",
        agentMeta: { bundleName: "b", familiarity: 2, sharedMissions: [], outcomes: [], a2a: "not-an-object" },
      }),
    )
    const got = await s.get("agent")
    expect(got?.agentMeta?.bundleName).toBe("b")
    expect(got?.agentMeta?.familiarity).toBe(2)
    expect(got?.agentMeta?.a2a).toBeUndefined()
  })

  it("ignores non-JSON and array-shaped files in the directory", async () => {
    const { store: s, friendsPath } = store()
    await s.put("rec-1", makeRecord())
    writeFileSync(join(friendsPath, "notjson.json"), "{ this is not json")
    writeFileSync(join(friendsPath, "array.json"), "[1,2,3]")
    writeFileSync(join(friendsPath, "ignored.txt"), "irrelevant")
    const all = await s.listAll()
    expect(all.map((r) => r.id)).toEqual(["rec-1"])
    expect(await s.findByExternalId("aad", "aad-1")).not.toBeNull()
  })

  it("caps long note values on write", async () => {
    const { store: s } = store()
    const huge = "x".repeat(300 * 1024) // > EVENT_CONTENT_MAX_CHARS (256KiB)
    await s.put("rec-1", makeRecord({ notes: { bio: { value: huge, savedAt: "2026-01-01T00:00:00.000Z" } } }))
    const got = await s.get("rec-1")
    const stored = got?.notes.bio.value ?? ""
    expect(stored.length).toBeLessThan(huge.length)
    expect(stored).toContain("[truncated")
  })

  it("does not cap short note values", async () => {
    const { store: s } = store()
    await s.put("rec-1", makeRecord({ notes: { bio: { value: "short bio", savedAt: "2026-01-01T00:00:00.000Z" } } }))
    const got = await s.get("rec-1")
    expect(got?.notes.bio.value).toBe("short bio")
  })

  it("two stores over the same dir see each other's writes", async () => {
    const dir = freshDir()
    dirs.push(dir)
    const friendsPath = join(dir, "friends")
    mkdirSync(friendsPath, { recursive: true })
    const a = new FileFriendStore(friendsPath)
    await a.put("rec-1", makeRecord())
    const b = new FileFriendStore(friendsPath)
    expect((await b.get("rec-1"))?.name).toBe("Jordan")
  })

  describe("ids that would leave the friends directory (#212)", () => {
    function storeWithOutsider(): { store: FileFriendStore; dir: string; friendsPath: string } {
      const dir = freshDir()
      dirs.push(dir)
      const friendsPath = join(dir, "friends")
      const s = new FileFriendStore(friendsPath)
      writeFileSync(join(dir, "outside.json"), JSON.stringify(makeRecord({ id: "outside", name: "Outsider" })))
      mkdirSync(join(friendsPath, "sub"))
      writeFileSync(join(friendsPath, "sub", "inner.json"), JSON.stringify(makeRecord({ id: "inner", name: "Inner" })))
      return { store: s, dir, friendsPath }
    }

    it("get does not read a JSON file outside the friends directory", async () => {
      const { store: s } = storeWithOutsider()
      expect(await s.get("../outside")).toBeNull()
    })

    it("get does not read a JSON file in a folder under the friends directory", async () => {
      const { store: s } = storeWithOutsider()
      expect(await s.get("sub/inner")).toBeNull()
    })

    it("get still finds a record by a name that is not a record id", async () => {
      const { store: s } = storeWithOutsider()
      await s.put("rec-1", makeRecord({ name: "Ana Lu" }))
      expect((await s.get("Ana Lu"))?.id).toBe("rec-1")
    })

    it("delete refuses an id that leaves the friends directory and removes nothing", async () => {
      const { store: s, dir } = storeWithOutsider()
      await expect(s.delete("../outside")).rejects.toThrow("friend record id is invalid")
      expect(readFileSync(join(dir, "outside.json"), "utf-8")).toContain("Outsider")
    })
  })

  describe("when the friends directory becomes unreadable", () => {
    // Construct the store (which mkdir's the path), then swap the directory for a
    // regular file so directory reads/unlinks fail with ENOTDIR — exercising the
    // fail-closed error propagation paths (#215).
    function storeOverClobberedDir(): FileFriendStore {
      const dir = freshDir()
      dirs.push(dir)
      const friendsPath = join(dir, "friends")
      const s = new FileFriendStore(friendsPath)
      rmdirSync(friendsPath)
      writeFileSync(friendsPath, "not a directory")
      return s
    }

    function storeOverRemovedDir(): FileFriendStore {
      const dir = freshDir()
      dirs.push(dir)
      const friendsPath = join(dir, "friends")
      const s = new FileFriendStore(friendsPath)
      rmdirSync(friendsPath)
      return s
    }

    it("findByExternalId rejects on an unreadable directory instead of returning null (#215)", async () => {
      await expect(storeOverClobberedDir().findByExternalId("aad", "x")).rejects.toThrow()
    })

    it("hasAnyFriends rejects (fails closed) instead of reporting an empty store", async () => {
      await expect(storeOverClobberedDir().hasAnyFriends()).rejects.toThrow()
    })

    it("listAll rejects on an unreadable directory instead of returning [] (#215)", async () => {
      await expect(storeOverClobberedDir().listAll()).rejects.toThrow()
    })

    it("get by id and by name both reject on an unreadable directory instead of returning null (#215)", async () => {
      await expect(storeOverClobberedDir().get("rec-1")).rejects.toThrow()
      await expect(storeOverClobberedDir().get("Ana Lu")).rejects.toThrow()
    })

    it("returns empty/null when the directory is genuinely absent (ENOENT)", async () => {
      const s = storeOverRemovedDir()
      expect(await s.findByExternalId("aad", "x")).toBeNull()
      expect(await s.listAll()).toEqual([])
      expect(await s.get("rec-1")).toBeNull()
      expect(await s.get("Ana Lu")).toBeNull()
    })

    it("delete rethrows a non-ENOENT error", async () => {
      // unlink of `${friendsPath}/rec.json` where friendsPath is a file → ENOTDIR.
      await expect(storeOverClobberedDir().delete("rec")).rejects.toMatchObject({
        code: "ENOTDIR",
      })
    })
  })
})
