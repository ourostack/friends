// What a release writes to disk, kept in record-format.json so that a change to it shows. An older Ouro may not be able
// to read a changed record, so the release preflight asks for a newer `engines["ouro-v2"]` when that file changes.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import * as ts from "typescript"
import { afterEach, describe, expect, it, vi } from "vitest"

import { FileFriendStore, FileRosterStore, openFileBundle, recordMission, rostersDirFor } from "../index"
import type { FriendRecord, Impression, MissionRecord, NoteProvenance } from "../index"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const { assessRecordFormat } = createRequire(import.meta.url)(join(ROOT, "scripts/release-preflight.cjs"))

/** Each kind of file, and the type of a record in it. `_rhythms/<friendId>.json` has no type of its own: the samples show it. */
const RECORDS: Record<string, [source: string, type: string]> = {
  "<id>.json": ["types.ts", "FriendRecord"],
  "<id>.json (shared: additional _sync field)": ["friend-join.ts", "Sync"],
  "_audit/control.jsonl": ["audit.ts", "ControlPlaneAuditRecord"],
  "_external-id-claims/<digest>.json": ["store-file.ts", "ExternalIdClaimJournal"],
  "_grants/<id>.json": ["types.ts", "ShareGrant"],
  "_impressions/<subject>.jsonl": ["living/join.ts", "ImpressionLine"],
  "_living/forgotten.jsonl": ["living/join.ts", "Wiped"],
  "_living/state.jsonl": ["living/join.ts", "StateLine"],
  "_missions/<id>.json": ["types.ts", "MissionRecord"],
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
      // A field left out and one that is undefined are the same on disk.
      const members = type.types.filter((member) => !(member.flags & ts.TypeFlags.Undefined)).map((member) => shape(member, within))
      return members.length === 1 ? members[0] : { "one of": members.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) }
    }
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return checker.typeToString(type)
    if (within.includes(type) || checker.isTupleType(type)) throw new Error(`shapes() can't write out ${checker.typeToString(type)}: it holds itself, or is a tuple`)
    const inner = [...within, type]
    if (checker.isArrayType(type)) return [shape(checker.getTypeArguments(type as ts.TypeReference)[0], inner)]
    const fields = checker.getPropertiesOfType(type).map((field) => {
      const optional = (field.flags & ts.SymbolFlags.Optional) !== 0
      return [`${field.name}${optional ? "?" : ""}`, shape(checker.getTypeOfSymbol(field), inner)] as const
    })
    const keyed = checker.getIndexInfosOfType(type).map((info) => [`<${checker.typeToString(info.keyType)}>`, shape(info.type, inner)] as const)
    return Object.fromEntries([...fields, ...keyed].sort(([a], [b]) => (a < b ? -1 : 1)))
  }
  return Object.fromEntries(Object.entries(RECORDS).map(([file, [source, name]]) => {
    const declared = program.getSourceFile(join(ROOT, "src", source))!.statements
      .find((node): node is ts.InterfaceDeclaration | ts.TypeAliasDeclaration => (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === name)
    if (!declared) throw new Error(`no type ${name} in src/${source}: name the new one in RECORDS`)
    return [file, shape(checker.getTypeAtLocation(declared.name), [])]
  }))
}

const NOW = "2026-01-02T03:04:05.000Z"

const AGENT_B = { agentId: "agent-b", agentName: "B" }
const PROVENANCE: NoteProvenance = { origin: "imported", importedAt: NOW, assertedBy: AGENT_B, source: { channel: "cli", sourceId: "s-1", observedAt: NOW, assertingFriendId: "sam" } }
const TASK = { requestId: "r-1", summary: "book a hut", details: "for two", inputs: { nights: "2" } }
const RESULT = { requestId: "r-1", summary: "booked", artifact: "a receipt", outputs: { price: "80" }, provenance: PROVENANCE }
const IMPORTED = { value: "likes tea", importedAt: NOW, assertedBy: AGENT_B, originallyAssertedBy: AGENT_B }
const OUTCOME = { missionId: "hike", result: "success" as const, timestamp: NOW, note: "went well" }

/** A friend and a mission with every field they can have. */
const FRIEND: FriendRecord = {
  id: "pat", name: "Pat", role: "friend", trustLevel: "friend", admissionState: "active", initiativePolicy: "proactive", capabilityProfileId: "profile", kind: "agent",
  relationshipPolicy: { schemaVersion: 1, version: 1, preferences: { tone: { value: "short", provenance: "stated", version: 1, source: "pat", expiresAt: NOW } } },
  delegationGrant: { scope: "principal_commands", grantedAt: NOW, source: "owner" }, connections: [{ name: "Sam", relationship: "sibling" }],
  externalIds: [{ provider: "aad", externalId: "pat@example.com", tenantId: "tenant", linkedAt: NOW }], tenantMemberships: ["tenant"], toolPreferences: { ado: "short" },
  notes: { tea: { value: "likes tea", savedAt: NOW, provenance: PROVENANCE, shareable: true } }, importedNotes: { "agent-b": { tea: IMPORTED } },
  importedExternalIds: [{ provider: "aad", externalId: "pat@example.org", tenantId: "tenant", assertedBy: AGENT_B, importedAt: NOW }],
  importedOutcomes: { "agent-b": [{ ...OUTCOME, importedAt: NOW, assertedBy: AGENT_B }] }, trustReset: { at: NOW, reason: "did_changed", previousDid: "did:key:a", previousTrust: "friend" },
  retiredDids: { "did:key:previous": "did:key:b" },
  agentMeta: {
    bundleName: "pat", familiarity: 1, sharedMissions: ["hike"], outcomes: [{ ...OUTCOME, provenance: PROVENANCE }],
    identity: { did: "did:key:b", pinnedKey: "key", handle: "pat", pinnedAt: NOW },
    a2a: { cardUrl: "https://example.com/card", endpointUrl: "https://example.com/a2a", agentId: "did:key:b", protocolVersion: "1", relay: { url: "https://example.com/relay", handle: "pat" }, did: "did:key:b" },
    mailbox: { repo: "example/mailbox", selfOutboxAgentId: "pat" },
  },
  totalTokens: 1, createdAt: NOW, updatedAt: NOW, schemaVersion: 1,
}
const MISSION: MissionRecord = {
  id: "mission", missionKey: "hike", title: "Hike", status: "active", participants: [AGENT_B], outcomes: [{ ...OUTCOME, provenance: PROVENANCE }],
  learnings: { hut: { value: "closed on Mondays", savedAt: NOW, provenance: PROVENANCE, shareable: true } }, importedLearnings: { "agent-b": { hut: IMPORTED } },
  coordination: { assignee: AGENT_B, assignedAt: NOW, log: [{ intent: "handoff", fromAgentId: "agent-b", note: "yours", proposedAssignee: AGENT_B, at: NOW, provenance: PROVENANCE }] },
  delegations: { "r-1": { task: TASK, assignee: AGENT_B, provenance: PROVENANCE } }, importedDelegations: { "agent-b": { "r-1": { task: TASK, provenance: PROVENANCE } } },
  results: { "r-1": RESULT }, importedResults: { "agent-b": { "r-1": RESULT } }, createdAt: NOW, updatedAt: NOW, schemaVersion: 1,
}

/** The files themselves, for made-up friends, rooms and missions: their names and how the text is laid out. Some records
 * are given whole, and some friends makes itself. */
async function samples(root: string): Promise<Record<string, string[]>> {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) })
  const dir = join(root, "friends")
  const { store, grants, missions, audit, living } = openFileBundle(dir)
  await store.put("pat", FRIEND)
  await store.claimExternalId({ externalId: { provider: "local", externalId: "sam", linkedAt: NOW }, target: { kind: "create", record: { id: "sam", name: "Sam" } } })
  await grants.put("grant", { id: "grant", subjectKey: "pat", recipientAgentId: "agent-b", scope: "name", grantedAt: NOW, expiresAt: NOW, revokedAt: NOW })
  await missions.put("mission", MISSION)
  await recordMission(missions, { missionKey: "swim", title: "Swim", learnings: [{ key: "lake", value: "cold" }], outcomes: [{ missionId: "swim", result: "partial" }] })
  await audit.append({ action: "set_access", targetId: "pat", targetDid: "did:key:b", level: "friend", basis: "direct", admissionState: "active", initiativePolicy: "none", capabilityProfileId: null, actor: "owner", originSense: "cli", ts: NOW })
  const rosters = new FileRosterStore(rostersDirFor(dir))
  await rosters.putRoster({ accountId: "home", members: [], epoch: 1, sig: "sig" })
  await rosters.putPin({ accountId: "home", rosterKey: "key", pinnedAt: NOW })
  const heard = { type: "message" as const, from: "pat", at: NOW }
  const full = { ...heard, to: ["agent"], replyTo: "o-0", messageId: "m-1", text: "hello", reaction: "heart", signals: ["thanks" as const], impressionId: "i-1", limitId: "i-1", read: ["m-0"] }
  await living.updateRoom("group:hikes", () => ({ id: "group:hikes", name: "Hikes", kind: "group", roster: { members: [{ provider: "imessage-handle", externalId: "+15550100", displayName: "Pat", kind: "human" }], updatedAt: NOW }, timeZone: "Europe/Paris", createdAt: NOW, lastReflectedAt: NOW, read: { pat: NOW }, briefedUntil: NOW, briefed: { pat: NOW }, observations: [{ ...full, id: "o-1" }, { ...heard, id: "o-2", text: "bye" }, { ...heard, id: "o-3", told: NOW, text: "late" }] }))
  await living.updateRoom("group:hikes", (room) => ({ ...room!, observations: room!.observations.filter(({ id }) => id !== "o-2") }))
  const limit: Impression = { id: "i-1", about: { person: "pat" }, kind: "limit", text: "no calls after six", topic: "calls", basis: "stated", strength: 1, confirmations: 1, formedAt: NOW, lastConfirmedAt: NOW, lastContradictedAt: NOW, contradictions: 1, saidAt: NOW, saidBy: "pat", secret: true, validFrom: NOW, validUntil: NOW, evidence: [{ room: "group:hikes", observationId: "o-1", at: NOW, quote: "hello" }] }
  await living.updateImpressions({ person: "pat" }, () => [limit, { ...limit, id: "i-2" }, { ...limit, id: "i-3" }, { ...limit, id: "i-4", kind: "follow_up", text: "ask about the hut", doneAt: NOW, overtakenBy: "o-1" }])
  await living.updateImpressions({ person: "pat" }, (all) => all.filter(({ id }) => id !== "i-2"))
  await living.updateImpressions({ person: "pat" }, (all) => all.filter(({ id }) => id !== "i-3"), "let go")
  await living.updateRhythm("pat", () => ({ schemaVersion: 1, friendId: "pat", timeZone: "Europe/Paris", timeZoneBasis: "stated", timeZoneSource: "person", updatedAt: NOW, utcHourCounts: new Array<number>(24).fill(0), messages: 1, activeDays: 1 }))
  await living.updateRhythm("sam", () => ({ schemaVersion: 1, friendId: "sam", updatedAt: NOW, utcHourCounts: new Array<number>(24).fill(0), messages: 1, activeDays: 1, lastDay: 1, lastSeenAt: NOW }))
  await living.deleteRhythm("sam")
  await living.putState({ dreamEveryHours: 12, lastDreamAt: NOW })
  await living.noteForgotten({ about: { person: "sam" }, at: NOW, keepsLimits: true })
  const files = (readdirSync(dir, { recursive: true }) as string[]).map((name) => join(dir, name)).filter((file) => statSync(file).isFile()).sort()
  // New on each run: the name of this copy of the bundle, and every random id.
  const settled = (text: string) => text.replace(/("(?:by|copy)":")[0-9a-f]{10}"/g, '$1<copy>"').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<uuid>")
  const ordinary = Object.fromEntries(files.map((file) => [settled(relative(dir, file).replaceAll("\\", "/")), settled(readFileSync(file, "utf8")).split("\n")]))
  // The same path has two writer modes. Keep the ordinary sample so a default change is visible too.
  const shared = new FileFriendStore(dir, { sharedRecords: 1, maxSyncBytes: 16_384 })
  await shared.put("pat", FRIEND)
  const text = readFileSync(join(dir, "pat.json"), "utf8")
  return { ...ordinary, "pat.json (shared)": settled(text).replace(/"[a-f0-9]{32}":\{"writes":/, '"<writer>":{"writes":').split("\n") }
}

const WHAT_TO_DO =
  'This change alters what is on disk. If you meant it to, raise engines["ouro-v2"] in package.json and package-lock.json to the oldest Ouro ' +
  "release that reads it, then run: npx vitest run src/__tests__/record-format.test.ts -u"

afterEach(() => { vi.useRealTimers() })

describe("what a release writes to disk", () => {
  it("is what record-format.json says", async () => {
    const root = mkdtempSync(join(tmpdir(), "record-format-"))
    try {
      const now = { records: shapes(), files: await samples(root) }
      await expect(`${JSON.stringify(now, null, 2)}\n`, WHAT_TO_DO).toMatchFileSnapshot("../../record-format.json")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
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
