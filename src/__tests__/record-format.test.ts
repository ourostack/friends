// What a release writes to disk, kept in record-format.json so that a change to it shows. An older Ouro may not be able
// to read a changed record, so the release preflight asks for a newer `engines["ouro-v2"]` when that file changes.
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import * as ts from "typescript"
import { afterEach, describe, expect, it, vi } from "vitest"

import { FileRosterStore, openFileBundle, rostersDirFor } from "../index"
import type { FriendRecord, Impression, MissionRecord } from "../index"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const { assessRecordFormat } = createRequire(import.meta.url)(join(ROOT, "scripts/release-preflight.cjs"))

/** Each kind of file, and the type of a record in it. */
const RECORDS: Record<string, [source: string, type: string]> = {
  "<id>.json": ["types.ts", "FriendRecord"],
  "_audit/control.jsonl": ["audit.ts", "ControlPlaneAuditRecord"],
  "_external-id-claims/<digest>.json": ["store-file.ts", "ExternalIdClaimJournal"],
  "_grants/<id>.json": ["types.ts", "ShareGrant"],
  "_impressions/<subject>.jsonl": ["living/join.ts", "ImpressionLine"],
  "_living/forgotten.jsonl": ["living/join.ts", "Wiped"],
  "_living/state.jsonl": ["living/join.ts", "StateLine"],
  "_missions/<id>.json": ["types.ts", "MissionRecord"],
  "_rhythms/<friendId>.json": ["living/types.ts", "PersonRhythm"],
  "_rhythms/<friendId>.jsonl": ["living/join.ts", "RhythmLine"],
  "_rooms/<room>.jsonl": ["living/join.ts", "RoomLine"],
  "_rosters/<accountId>.pin.json": ["roster-store.ts", "RosterPin"],
  "_rosters/<accountId>.roster.json": ["roster-store.ts", "AccountRoster"],
}

/** Every field and value of those types, whatever they are called or say in comments. */
function shapes(): Record<string, unknown> {
  const files = Object.values(RECORDS).map(([source]) => join(ROOT, "src", source))
  const program = ts.createProgram(files, { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, skipLibCheck: true, types: ["node"], typeRoots: [join(ROOT, "node_modules/@types")] })
  const checker = program.getTypeChecker()
  const shape = (type: ts.Type, within: ts.Type[]): unknown => {
    if (type.isUnion()) {
      const members = type.types.map((member) => shape(member, within)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
      return { "one of": members }
    }
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return checker.typeToString(type)
    if (within.includes(type)) throw new Error(`${checker.typeToString(type)} holds itself, which shapes() can't write out`)
    const inner = [...within, type]
    if (checker.isArrayType(type)) return [shape(checker.getTypeArguments(type as ts.TypeReference)[0], inner)]
    const fields = checker.getPropertiesOfType(type).map((field) => {
      const optional = (field.flags & ts.SymbolFlags.Optional) !== 0
      const own = checker.getTypeOfSymbol(field)
      return [`${field.name}${optional ? "?" : ""}`, shape(optional ? checker.getNonNullableType(own) : own, inner)] as const
    })
    const keyed = checker.getIndexInfosOfType(type).map((info) => [`<${checker.typeToString(info.keyType)}>`, shape(info.type, inner)] as const)
    return Object.fromEntries([...fields, ...keyed].sort(([a], [b]) => (a < b ? -1 : 1)))
  }
  return Object.fromEntries(Object.entries(RECORDS).map(([file, [source, name]]) => {
    const declared = program.getSourceFile(join(ROOT, "src", source))!.statements
      .find((node): node is ts.InterfaceDeclaration | ts.TypeAliasDeclaration => (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === name)
    return [file, shape(checker.getTypeAtLocation(declared!.name), [])]
  }))
}

const NOW = "2026-01-02T03:04:05.000Z"

/** The files themselves, from one made-up friend, room and mission: their names and how the text is laid out. */
async function samples(): Promise<Record<string, string[]>> {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) })
  const dir = join(mkdtempSync(join(tmpdir(), "record-format-")), "friends")
  const { store, grants, missions, audit, living } = openFileBundle(dir)
  const friend: FriendRecord = { id: "pat", name: "Pat", trustLevel: "friend", externalIds: [], tenantMemberships: [], toolPreferences: {}, notes: { tea: { value: "likes tea", savedAt: NOW } }, totalTokens: 0, createdAt: NOW, updatedAt: NOW, schemaVersion: 1 }
  await store.put("pat", friend)
  await store.claimExternalId({ externalId: { provider: "local", externalId: "pat", linkedAt: NOW }, target: { kind: "link", friendId: "pat" } })
  await grants.put("grant", { id: "grant", subjectKey: "pat", recipientAgentId: "agent-b", scope: "name", grantedAt: NOW })
  await missions.put("mission", { id: "mission", missionKey: "hike", title: "Hike", status: "active", participants: [], outcomes: [], learnings: {}, createdAt: NOW, updatedAt: NOW, schemaVersion: 1 } satisfies MissionRecord)
  await audit.append({ action: "set_trust", targetId: "pat", level: "friend", actor: "owner", ts: NOW })
  const rosters = new FileRosterStore(rostersDirFor(dir))
  await rosters.putRoster({ accountId: "home", members: [], epoch: 1, sig: "sig" })
  await rosters.putPin({ accountId: "home", rosterKey: "key", pinnedAt: NOW })
  const heard = { type: "message" as const, from: "pat", at: NOW }
  await living.updateRoom("group:hikes", () => ({ id: "group:hikes", kind: "group", createdAt: NOW, observations: [{ ...heard, id: "o-1", text: "hello" }, { ...heard, id: "o-2", text: "bye" }] }))
  await living.updateRoom("group:hikes", (room) => ({ ...room!, observations: room!.observations.slice(0, 1) }))
  const limit: Impression = { id: "i-1", about: { person: "pat" }, kind: "limit", text: "no calls after six", basis: "stated", strength: 1, confirmations: 1, formedAt: NOW, lastConfirmedAt: NOW, saidBy: "pat", evidence: [] }
  await living.updateImpressions({ person: "pat" }, () => [limit, { ...limit, id: "i-2" }, { ...limit, id: "i-3" }])
  await living.updateImpressions({ person: "pat" }, (all) => all.filter(({ id }) => id !== "i-2"))
  await living.updateImpressions({ person: "pat" }, (all) => all.filter(({ id }) => id !== "i-3"), "let go")
  await living.updateRhythm("pat", () => ({ schemaVersion: 1, friendId: "pat", timeZone: "Europe/Paris", timeZoneBasis: "stated", timeZoneSource: "person", updatedAt: NOW, utcHourCounts: new Array<number>(24).fill(0), messages: 1, activeDays: 1 }))
  await living.putState({ dreamEveryHours: 12, lastDreamAt: NOW })
  await living.noteForgotten({ about: { person: "sam" }, at: NOW, keepsLimits: true })
  const files = (readdirSync(dir, { recursive: true }) as string[]).map((name) => join(dir, name)).filter((file) => statSync(file).isFile()).sort()
  // Named anew on each run: this copy of the bundle, and the record's own nonce.
  const settled = (text: string) => text.replace(/("(?:by|copy)":")[0-9a-f]{10}"/g, '$1<copy>"').replace(/("recordIncarnation": ?")[^"]+"/g, '$1<nonce>"')
  return Object.fromEntries(files.map((file) => [relative(dir, file), settled(readFileSync(file, "utf8")).split("\n")]))
}

afterEach(() => { vi.useRealTimers() })

describe("what a release writes to disk", () => {
  // Failing? If you meant to change the records, raise engines["ouro-v2"] in package.json to the oldest Ouro release
  // that reads them, then run `npx vitest run src/__tests__/record-format.test.ts -u`.
  it("is what record-format.json says", async () => {
    const now = { records: shapes(), files: await samples() }
    await expect(`${JSON.stringify(now, null, 2)}\n`).toMatchFileSnapshot("../../record-format.json")
  }, 60_000)

  it("names one oldest Ouro, as the plain range its updater reads", () => {
    const engines = (file: string) => JSON.parse(readFileSync(join(ROOT, file), "utf8"))
    expect(engines("package.json").engines["ouro-v2"]).toMatch(/^>=\d+\.\d+\.\d+$/)
    expect(engines("package-lock.json").packages[""].engines).toEqual(engines("package.json").engines)
  })
})

describe("release preflight's record format check", () => {
  const release = (ouro: string | undefined, format: unknown) => ({ packageJson: ouro === undefined ? {} : { engines: { "ouro-v2": ouro } }, format })
  const [one, two] = [{ files: { a: ["1"] } }, { files: { a: ["2"] } }]

  it("asks for a newer Ouro when the records change, and never takes one back", () => {
    expect(assessRecordFormat(release(">=2.0.0", one), release(">=2.0.0", one)).ok).toBe(true)
    expect(assessRecordFormat(release(">=2.9.0", one), release(">=2.10.0", two)).ok).toBe(true)
    expect(assessRecordFormat(release(">=2.0.0", one), release(">=2.0.0", two)).message).toContain("raise engines")
    expect(assessRecordFormat(release(">=2.10.0", one), release(">=2.9.0", one)).message).toContain("lower")
  })

  it("asks for a plain range, and takes the first release that has one", () => {
    expect(assessRecordFormat(release(undefined, null), release(">=2.0.0", one)).ok).toBe(true)
    for (const range of [undefined, "^2.0.0", ">=2.0.0 || >=3.0.0", ">=2.0"]) expect(assessRecordFormat(release(">=2.0.0", one), release(range, one)).message).toContain("must be")
  })
})
