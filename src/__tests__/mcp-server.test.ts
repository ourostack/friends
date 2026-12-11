import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { PassThrough } from "node:stream"
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { createFriendsMcpServer as createRealServer, getToolSchemas } from "../mcp"
import { ready } from "../a2a-client/sodium"
import { didKeyIdentityFromEd25519 } from "../a2a-client/did-key"
import { serializeProof, signEnvelope } from "../a2a-client/sign"
import { coerceBool, coerceInt, coerceString, coerceOptionalString } from "../mcp/dispatch"
import { FileFriendStore, FileGrantStore, FileMissionStore, grantsDirFor, MemoryAuditSink } from "../index"
import type { FriendStore, FriendRecord, IdentityProvider, GrantStore, ShareGrant, MissionStore, MissionRecord, ControlPlaneAuditRecord, RoomGrantStore, ScopedRoomGrant } from "../index"

const sodium = await ready()
let lastStore: FriendStore | undefined
const createFriendsMcpServer: typeof createRealServer = (options) => {
  lastStore = options.store
  return createRealServer(options)
}

/** A deterministic did:key sender for a test agent name. */
function senderFor(name: string) {
  const seed = sodium.crypto_generichash(32, name)
  const pair = sodium.crypto_sign_seed_keypair(seed)
  return didKeyIdentityFromEd25519({ sodium, ed25519Pub: pair.publicKey, ed25519Priv: pair.privateKey })
}

/** The import tools take the signed envelope alone: sender and trust come from the signature and the store. */
async function signedImportArgs(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const name = args.fromAgentId
  const raw = args.envelope
  if (typeof name !== "string" || name.trim() === "" || args.trustOfSource === undefined) return args
  const parsed = typeof raw === "string" ? (() => { try { return JSON.parse(raw) } catch { return undefined } })() : raw
  if (!parsed || typeof parsed !== "object") return args
  const sender = senderFor(name)
  if (args.trustOfSource !== "stranger" && lastStore && !(await lastStore.findByExternalId("a2a-agent", sender.did))) {
    await lastStore.put(`peer-${name}`, {
      id: `peer-${name}`,
      name,
      role: "agent-peer",
      kind: "agent",
      trustLevel: args.trustOfSource as FriendRecord["trustLevel"],
      connections: [],
      externalIds: [{ provider: "a2a-agent", externalId: sender.did, linkedAt: "2026-03-14T18:00:00.000Z" }],
      createdAt: "2026-03-14T18:00:00.000Z",
      updatedAt: "2026-03-14T18:00:00.000Z",
      schemaVersion: 1,
    } as unknown as FriendRecord)
  }
  const body: Record<string, unknown> = { ...(parsed as Record<string, unknown>), fromAgentId: sender.did }
  delete body.proof
  body.proof = serializeProof(signEnvelope({ sodium, envelope: body, signerEd25519Priv: sender.ed25519Priv, signerDid: sender.did, signerKeyId: sender.keyId }))
  return { envelope: typeof raw === "string" ? JSON.stringify(body) : body }
}

// ── In-memory JSON-RPC/stdio harness ──
// The server processes `data` synchronously in its listener, so after writing a
// framed request and flushing the event loop once, the response is in the
// captured stdout buffer. Supports both Content-Length and newline framing.

interface JsonRpcResponse {
  jsonrpc: string
  id: number | string | null
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

// Yield through a real timer tick (timers phase), not just setImmediate. The
// server dispatches via `void handleRequest(...)`, which awaits the store; a
// FileFriendStore resolves a name lookup with real fs/promises I/O. A tight
// setImmediate-only poll loop runs in the check phase and can starve those
// pending I/O callbacks on a loaded runner, so the response never lands within
// the budget. A setTimeout(0) sequences after the poll phase and lets the
// awaited fs chain settle deterministically.
const flush = () => new Promise((r) => setTimeout(r, 0))

class Harness {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  out = ""
  constructor() {
    this.stdout.on("data", (chunk: Buffer) => {
      this.out += chunk.toString("utf-8")
    })
  }

  writeContentLength(msg: Record<string, unknown>): void {
    const body = JSON.stringify(msg)
    this.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  writeNewline(text: string): void {
    this.stdin.write(text + "\n")
  }

  /** Parse all framed responses currently in the buffer (auto-detect framing). */
  parseAll(): JsonRpcResponse[] {
    const responses: JsonRpcResponse[] = []
    let buf = this.out
    while (buf.length > 0) {
      if (buf.startsWith("Content-Length:")) {
        const headerEnd = buf.indexOf("\r\n\r\n")
        if (headerEnd === -1) break
        const len = parseInt(buf.slice(0, headerEnd).match(/Content-Length:\s*(\d+)/i)![1], 10)
        const bodyStart = headerEnd + 4
        const body = buf.slice(bodyStart, bodyStart + len)
        responses.push(JSON.parse(body))
        buf = buf.slice(bodyStart + len)
      } else {
        const nl = buf.indexOf("\n")
        if (nl === -1) break
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line.length > 0) responses.push(JSON.parse(line))
      }
    }
    return responses
  }

  /** Send a Content-Length request and return the response with the matching
   * id, waiting across event-loop ticks for async dispatch (e.g. a FileFriendStore
   * directory scan) to complete. */
  async call(msg: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = msg.id
    this.writeContentLength(msg)
    // Wait by time, not by ticks: a real directory scan on a loaded runner can outlast any fixed tick count.
    const deadline = Date.now() + 5_000
    do {
      await flush()
      const found = this.parseAll().find((r) => r.id === id)
      if (found) return found
    } while (Date.now() < deadline)
    throw new Error(`no response for id ${String(id)} within 5 s`)
  }

  /** Call a tool and return the parsed JSON payload from result.content[0].text. */
  async tool(name: string, rawArgs: Record<string, unknown>, id = nextId()): Promise<{ payload: unknown; isError: boolean }> {
    const args = name.startsWith("import_") ? await signedImportArgs(rawArgs) : rawArgs
    const res = await this.call({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
    const result = res.result as { content: Array<{ type: string; text: string }>; isError: boolean }
    return { payload: JSON.parse(result.content[0].text), isError: result.isError }
  }
}

let idCounter = 0
const nextId = () => ++idCounter

const NOW = "2026-03-14T18:00:00.000Z"

function makeStore(initial: FriendRecord[] = []): FriendStore {
  const records = new Map<string, FriendRecord>()
  for (const f of initial) records.set(f.id, f)
  return {
    async get(id) {
      return records.get(id) ?? null
    },
    async put(id, record) {
      records.set(id, record)
    },
    async delete(id) {
      records.delete(id)
    },
    async findByExternalId(provider, externalId, tenantId) {
      for (const r of records.values()) {
        if (r.externalIds.find((e) => e.provider === provider && e.externalId === externalId && (tenantId === undefined || e.tenantId === tenantId))) {
          return r
        }
      }
      return null
    },
    async hasAnyFriends() {
      return records.size > 0
    },
    async listAll() {
      return Array.from(records.values())
    },
  }
}

function ownerRecord(): FriendRecord {
  return {
    id: "owner-1",
    name: "operator",
    role: "family",
    trustLevel: "family",
    connections: [],
    externalIds: [{ provider: "local" as IdentityProvider, externalId: "operator", linkedAt: NOW }],
    tenantMemberships: [],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: NOW,
    updatedAt: NOW,
    schemaVersion: 1,
  }
}

// Seeds an owner imprint into a synchronous MemoryStore so the bundle is
// non-empty (the resolver imprints the FIRST friend as family/primary; seeding
// makes the next resolve_party land as a stranger).
function seedOwner(store: FriendStore): FriendRecord {
  const owner = ownerRecord()
  void store.put(owner.id, owner)
  return owner
}

describe("getToolSchemas", () => {
  it("returns exactly the 39 tools with object input schemas", () => {
    const schemas = getToolSchemas()
    const names = schemas.map((s) => s.name).sort()
    expect(names).toEqual(
      [
        "assess_standing",
        "channel_caps",
        "connect_to",
        "coordinate",
        "describe_trust",
        "evaluate_meeting_transition",
        "evaluate_room_scopes",
        "explain_standing",
        "get_coordination",
        "get_friend",
        "get_mission",
        "grant_room_scope",
        "grant_share",
        "import_coordination",
        "import_mission",
        "import_profile",
        "import_result",
        "link_identity",
        "list_friends",
        "list_missions",
        "list_shares",
        "onboard_agent",
        "record_interaction",
        "record_mission",
        "resolve_party",
        "resolve_room",
        "resolve_speaker",
        "revoke_room_scope",
        "revoke_share",
        "save_note",
        "send_result",
        "set_access",
        "set_preference",
        "set_trust",
        "share_mission",
        "share_profile",
        "unlink_identity",
        "upsert_group",
        "whoami",
      ].sort(),
    )
    expect(schemas).toHaveLength(39)
    for (const s of schemas) {
      expect(s.inputSchema.type).toBe("object")
      expect(typeof s.description).toBe("string")
      expect(s.description.length).toBeGreaterThan(0)
    }
  })

  it("declares required args where the tool needs them", () => {
    const byName = Object.fromEntries(getToolSchemas().map((s) => [s.name, s]))
    expect(byName.resolve_party.inputSchema.required).toContain("provider")
    expect(byName.resolve_party.inputSchema.required).toContain("externalId")
    expect(byName.get_friend.inputSchema.required).toContain("friendId")
    expect(byName.set_trust.inputSchema.required).toEqual(["friendId", "trustLevel"])
    expect(byName.set_preference.inputSchema.required).toEqual(["friendId", "key"])
    expect(byName.set_access.inputSchema.required).toEqual(["friendId"])
    expect(byName.whoami.inputSchema.required).toBeUndefined()
  })
})

describe("protocol layer", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  it("responds to initialize with protocol version, serverInfo, and tools capability", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.start()
    const res = await h.call({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    expect(res.result?.protocolVersion).toBe("2024-11-05")
    expect((res.result as { serverInfo: { name: string } }).serverInfo.name).toBe("friends-mcp-server")
    expect((res.result as { capabilities: { tools: unknown } }).capabilities.tools).toBeDefined()
    server.stop()
  })

  it("returns the schemas on tools/list", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.start()
    const res = await h.call({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    expect((res.result as { tools: unknown[] }).tools).toHaveLength(39)
    server.stop()
  })

  it("writes no response for a notification (no id)", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.start()
    h.writeContentLength({ jsonrpc: "2.0", method: "initialized" })
    await flush()
    expect(h.parseAll()).toHaveLength(0)
    server.stop()
  })

  it("returns -32601 for an unknown method", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.start()
    const res = await h.call({ jsonrpc: "2.0", id: 3, method: "nope/nope" })
    expect(res.error?.code).toBe(-32601)
    server.stop()
  })

  it("returns -32700 with id:null for a malformed body", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.start()
    const body = "{not json"
    h.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    await flush()
    const res = h.parseAll()[0]
    expect(res.error?.code).toBe(-32700)
    expect(res.id).toBeNull()
    server.stop()
  })

  it("skips an invalid Content-Length header and processes the next message", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.start()
    // A header block with no Content-Length value, followed by a real framed request.
    h.stdin.write("Content-Length:\r\n\r\n")
    const body = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" })
    h.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    await flush()
    const res = h.parseAll().find((r) => r.id === 9)
    expect(res).toBeDefined()
    server.stop()
  })

  it("handles newline-delimited framing and skips blank lines", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.start()
    h.writeNewline("") // blank line first — skipped
    h.writeNewline(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }))
    await flush()
    const responses = h.parseAll()
    expect(responses).toHaveLength(1)
    expect(responses[0].id).toBe(10)
    // response should be newline-framed (no Content-Length header)
    expect(h.out.startsWith("Content-Length:")).toBe(false)
    server.stop()
  })
})

describe("tools/call dispatch", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  function start(store: FriendStore) {
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()
    return server
  }

  it("resolve_party: created:true and stranger trust (after an owner seed)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const { payload } = await h.tool("resolve_party", {
      provider: "aad",
      externalId: "x1",
      displayName: "Stranger",
      channel: "teams",
    })
    const p = payload as { created: boolean; friend: FriendRecord; channel: { channel: string } }
    expect(p.created).toBe(true)
    expect(p.friend.trustLevel).toBe("stranger")
    expect(p.channel.channel).toBe("teams")
  })

  it("resolve_party: created:false on a re-resolve of the same identity", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    await h.tool("resolve_party", { provider: "aad", externalId: "x1", displayName: "S", channel: "teams" })
    const { payload } = await h.tool("resolve_party", { provider: "aad", externalId: "x1", displayName: "S", channel: "teams" })
    expect((payload as { created: boolean }).created).toBe(false)
  })

  it("describe_trust: success and not-found", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const ok = await h.tool("describe_trust", { friendId: owner.id, channel: "teams" })
    expect((ok.payload as { level: string }).level).toBe("family")
    const missing = await h.tool("describe_trust", { friendId: "nope", channel: "teams" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("not_found")
  })

  // An agent-peer record with 3 first-party successes + familiarity 3 ⇒ "proven".
  function provenPeer(): FriendRecord {
    return {
      ...ownerRecord(),
      id: "peer-1",
      name: "PeerBot",
      role: "agent-peer",
      kind: "agent",
      externalIds: [{ provider: "a2a-agent" as IdentityProvider, externalId: "peer-1", linkedAt: NOW }],
      agentMeta: {
        bundleName: "peerbot",
        familiarity: 3,
        sharedMissions: [],
        outcomes: [
          { missionId: "m1", result: "success", timestamp: NOW },
          { missionId: "m2", result: "success", timestamp: NOW },
          { missionId: "m3", result: "success", timestamp: NOW },
        ],
      },
    }
  }

  it("assess_standing: success returns a Standing; not-found is isError", async () => {
    const store = makeStore([provenPeer()])
    start(store)
    const ok = await h.tool("assess_standing", { friendId: "peer-1" })
    expect(ok.isError).toBe(false)
    const standing = ok.payload as { tier: string; basisCount: number }
    expect(standing.tier).toBe("proven")
    expect(standing.basisCount).toBe(3)
    const missing = await h.tool("assess_standing", { friendId: "ghost" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("not_found")
  })

  it("explain_standing: success returns a StandingExplanation with the trust guardrail; not-found is isError", async () => {
    const store = makeStore([provenPeer()])
    start(store)
    const ok = await h.tool("explain_standing", { friendId: "peer-1" })
    expect(ok.isError).toBe(false)
    const explanation = ok.payload as { standing: { tier: string }; advisory: string[] }
    expect(explanation.standing.tier).toBe("proven")
    expect(Array.isArray(explanation.advisory)).toBe(true)
    expect(explanation.advisory.length).toBeGreaterThan(0)
    expect(explanation.advisory.some((a) => a.includes("does not change") && a.includes("trust level"))).toBe(true)
    const missing = await h.tool("explain_standing", { friendId: "ghost" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("not_found")
  })

  it("get_friend: by id, by name, and not-found", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const byId = await h.tool("get_friend", { friendId: owner.id })
    expect((byId.payload as FriendRecord).id).toBe(owner.id)
    const missing = await h.tool("get_friend", { friendId: "ghost" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("not_found")
  })

  it("get_friend: name fallback via FileFriendStore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-getname-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      const owner = ownerRecord()
      await store.put(owner.id, owner) // awaited seed so the disk write completes
      start(store)
      const byName = await h.tool("get_friend", { friendId: "operator" })
      expect((byName.payload as FriendRecord).id).toBe(owner.id)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("get_friend: an id that climbs out of the friends directory is not found (#212)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-escape-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      const outsider = { ...ownerRecord(), id: "outside", name: "Outsider" }
      writeFileSync(join(dir, "outside.json"), JSON.stringify(outsider))
      start(store)
      const escaped = await h.tool("get_friend", { friendId: "../outside" })
      expect(escaped.isError).toBe(true)
      expect((escaped.payload as { status: string }).status).toBe("not_found")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("list_friends: filters by trust and kind and slices by limit", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    await h.tool("onboard_agent", { name: "Bot", agentId: "peer-1" })
    await h.tool("resolve_party", { provider: "aad", externalId: "x1", displayName: "S", channel: "teams" })
    const all = await h.tool("list_friends", {})
    expect((all.payload as FriendRecord[]).length).toBe(3)
    const agents = await h.tool("list_friends", { kind: "agent" })
    expect((agents.payload as FriendRecord[]).every((f) => f.kind === "agent")).toBe(true)
    const family = await h.tool("list_friends", { trust: "family" })
    expect((family.payload as FriendRecord[]).every((f) => f.trustLevel === "family")).toBe(true)
    const limited = await h.tool("list_friends", { limit: "2" })
    expect((limited.payload as FriendRecord[]).length).toBe(2)
    const limitedNum = await h.tool("list_friends", { limit: 0 })
    expect(limitedNum.isError).toBe(false)
    expect(limitedNum.payload).toEqual([])
  })

  it("list_friends: rejects unrecognized trust, kind, or invalid/negative limit (#215)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    for (const args of [
      { trust: "famly" },
      { trust: "" },
      { trust: 5 },
      { kind: "bot" },
      { kind: "" },
      { kind: 5 },
      { limit: -1 },
      { limit: "-1" },
      { limit: 1.5 },
      { limit: "1.5" },
      { limit: "abc" },
      { limit: "" },
      { limit: null },
      { limit: "999999999999999999999999" },
    ]) {
      const r = await h.tool("list_friends", args)
      expect(r.isError, JSON.stringify(args)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(args)).toBe("invalid")
    }
  })

  it("save_note: success and override_required, with string override coercion", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const saved = await h.tool("save_note", { friendId: owner.id, type: "note", key: "role", content: "PM" })
    expect(saved.isError).toBe(false)
    expect((saved.payload as { status: string }).status).toBe("saved")
    const blocked = await h.tool("save_note", { friendId: owner.id, type: "note", key: "role", content: "Eng" })
    expect(blocked.isError).toBe(true)
    expect((blocked.payload as { status: string }).status).toBe("override_required")
    const overridden = await h.tool("save_note", { friendId: owner.id, type: "note", key: "role", content: "Eng", override: "true" })
    expect(overridden.isError).toBe(false)
    expect((overridden.payload as { status: string }).status).toBe("saved")
  })

  it("save_note: unknown type string yields an invalid result", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const bad = await h.tool("save_note", { friendId: owner.id, type: "bogus", content: "x" })
    expect(bad.isError).toBe(true)
    expect((bad.payload as { status: string }).status).toBe("invalid")
  })

  it("record_interaction: usage-only accumulates tokens", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const r = await h.tool("record_interaction", { friendId: owner.id, usage: { output_tokens: 42 } })
    expect(r.payload).toMatchObject({ ok: true, status: "recorded", tokensAccumulated: true })
    const after = await h.tool("get_friend", { friendId: owner.id })
    expect((after.payload as FriendRecord).totalTokens).toBe(42)
  })

  it("record_interaction: outcome-only (string-encoded) records the outcome with coerced familiarityDelta", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const agent = await h.tool("onboard_agent", { name: "Bot", agentId: "peer-1" })
    const agentId = (agent.payload as FriendRecord).id
    const r = await h.tool("record_interaction", {
      friendId: agentId,
      outcome: JSON.stringify({ missionId: "m1", result: "success", note: "done" }),
      familiarityDelta: "3",
    })
    const payload = r.payload as { outcome: FriendRecord }
    expect(payload.outcome.agentMeta?.outcomes).toHaveLength(1)
    expect(payload.outcome.agentMeta?.familiarity).toBe(3)
  })

  it("record_interaction: usage and outcome together", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const agent = await h.tool("onboard_agent", { name: "Bot", agentId: "peer-1" })
    const agentId = (agent.payload as FriendRecord).id
    const r = await h.tool("record_interaction", {
      friendId: agentId,
      usage: { output_tokens: 10 },
      outcome: { missionId: "m1", result: "partial" },
    })
    const payload = r.payload as { tokensAccumulated: boolean; outcome: FriendRecord }
    expect(payload.tokensAccumulated).toBe(true)
    expect(payload.outcome.agentMeta?.outcomes).toHaveLength(1)
  })

  it("record_interaction: a friend that doesn't exist is not_found, with usage or an outcome (#214)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    for (const args of [{ outcome: { missionId: "m1", result: "success" } }, { usage: { output_tokens: 5 } }]) {
      const r = await h.tool("record_interaction", { friendId: "ghost", ...args })
      expect(r.isError).toBe(true)
      expect((r.payload as { status: string }).status).toBe("not_found")
    }
  })

  it("record_interaction: usage or an outcome that can't be read is invalid and saves nothing (#214)", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const bad = [
      { outcome: "{bad json" },
      { usage: "{bad json" },
      { usage: { output_tokens: -3 } },
      { usage: { output_tokens: "10" } },
      { usage: { input_tokens: 10 } },
      { outcome: { missionId: "", result: "success" } },
      { outcome: { missionId: "m1", result: "great" } },
      { outcome: ["m1"] },
    ]
    for (const args of bad) {
      const r = await h.tool("record_interaction", { friendId: owner.id, ...args })
      expect(r.isError, JSON.stringify(args)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(args)).toBe("invalid")
    }
    const after = await h.tool("get_friend", { friendId: owner.id })
    expect((after.payload as FriendRecord).totalTokens).toBe(0)
    expect((after.payload as FriendRecord).agentMeta?.outcomes ?? []).toEqual([])
  })

  it("record_interaction: zero output tokens says nothing was accumulated (#214)", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const r = await h.tool("record_interaction", { friendId: owner.id, usage: { output_tokens: 0 } })
    expect(r.isError).toBe(false)
    expect(r.payload).toMatchObject({ ok: true, status: "recorded", tokensAccumulated: false })
  })

  it("record_interaction: a friend named rather than given by uuid is recorded (#213)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-byname-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      const owner = ownerRecord()
      await store.put(owner.id, owner)
      start(store)
      const r = await h.tool("record_interaction", { friendId: owner.name, usage: { output_tokens: 7 } })
      expect(r.isError).toBe(false)
      expect(r.payload).toMatchObject({ ok: true, status: "recorded", tokensAccumulated: true })
      expect((await store.get(owner.id))?.totalTokens).toBe(7)
      const note = await h.tool("save_note", { friendId: owner.name, type: "note", key: "k", content: "v" })
      expect(note.isError).toBe(false)
      expect((await store.get(owner.id))?.notes.k?.value).toBe("v")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("record_interaction: an outcome for someone who isn't an agent is invalid and saves nothing, since only agent records keep outcomes (#214)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-outcome-human-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      const owner = ownerRecord()
      await store.put(owner.id, owner)
      const agent = { ...ownerRecord(), id: "agent-1", name: "Bot", kind: "agent" as const, role: "stranger", trustLevel: "stranger" as const, externalIds: [] }
      await store.put(agent.id, agent)
      start(store)
      const human = await h.tool("record_interaction", { friendId: owner.id, usage: { output_tokens: 7 }, outcome: { missionId: "m1", result: "success" } })
      expect(human.isError).toBe(true)
      expect((human.payload as { status: string }).status).toBe("invalid")
      expect((await store.get(owner.id))?.totalTokens ?? 0).toBe(owner.totalTokens ?? 0)
      const bot = await h.tool("record_interaction", { friendId: "Bot", outcome: { missionId: "m1", result: "success" } })
      expect(bot.isError).toBe(false)
      expect((await store.get("agent-1"))?.agentMeta?.outcomes?.map((o) => o.missionId)).toEqual(["m1"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a name two records share, or no friendId at all, finds no friend and changes nothing (#213 review)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-byname-twins-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      const carol = (id: string, trustLevel: "stranger" | "family") => ({ ...ownerRecord(), id, name: "Carol", role: trustLevel, trustLevel, externalIds: [] })
      await store.put("a-carol", carol("a-carol", "stranger"))
      await store.put("b-carol", carol("b-carol", "family"))
      await store.put("nameless", { ...ownerRecord(), id: "nameless", name: "", role: "stranger", trustLevel: "stranger", externalIds: [] })
      start(store)
      const twin = await h.tool("set_trust", { friendId: "carol", trustLevel: "family" })
      expect(twin.isError).toBe(true)
      expect((twin.payload as { status: string }).status).toBe("not_found")
      const none = await h.tool("set_trust", { trustLevel: "family" })
      expect((none.payload as { status: string }).status).toBe("not_found")
      expect((await store.get("a-carol"))?.trustLevel).toBe("stranger")
      expect((await store.get("nameless"))?.trustLevel).toBe("stranger")
      expect(await store.get("")).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("set_trust, link_identity and unlink_identity work on a friend named rather than given by uuid, and keep the record (#213)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-byname-trust-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      const friend = { ...ownerRecord(), id: "carol-1", name: "Carol", role: "acquaintance", trustLevel: "acquaintance" as const, externalIds: [] }
      await store.put(friend.id, friend)
      start(store)
      const trust = await h.tool("set_trust", { friendId: "Carol", trustLevel: "friend" })
      expect(trust.isError).toBe(false)
      expect((await store.get("carol-1"))?.trustLevel).toBe("friend")
      const link = await h.tool("link_identity", { friendId: "Carol", provider: "email-address", externalId: "carol@example.com" })
      expect(link.isError).toBe(false)
      // Linking again by name finds no other holder: the record itself is never treated as a duplicate.
      const again = await h.tool("link_identity", { friendId: "Carol", provider: "email-address", externalId: "carol@example.com" })
      expect((again.payload as { status: string }).status).toBe("noop")
      expect(await store.get("carol-1")).not.toBeNull()
      const unlink = await h.tool("unlink_identity", { friendId: "Carol", provider: "email-address", externalId: "carol@example.com" })
      expect(unlink.isError).toBe(false)
      expect((await store.get("carol-1"))?.externalIds).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("record_interaction: neither usage nor outcome is a noop", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const r = await h.tool("record_interaction", { friendId: owner.id })
    expect((r.payload as { status: string }).status).toBe("noop")
  })

  it("upsert_group: promotes a stranger to acquaintance (participants string-encoded)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    await h.tool("resolve_party", { provider: "aad", externalId: "x1", displayName: "S", channel: "teams" })
    const r = await h.tool("upsert_group", {
      groupExternalId: "group:proof;+;g1",
      participants: JSON.stringify([{ provider: "aad", externalId: "x1", displayName: "S" }]),
    })
    const results = r.payload as Array<{ trustLevel: string }>
    expect(results[0].trustLevel).toBe("acquaintance")
  })

  it("set_trust: updates the trust level", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    const r = await h.tool("set_trust", { friendId: owner.id, trustLevel: "friend" })
    expect((r.payload as { record: FriendRecord }).record.trustLevel).toBe("friend")
  })

  it("set_trust: a level that isn't family, friend, acquaintance or stranger is invalid and changes nothing (#217)", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    for (const trustLevel of [undefined, "", "admin", "Friend"]) {
      const r = await h.tool("set_trust", { friendId: owner.id, ...(trustLevel === undefined ? {} : { trustLevel }) })
      expect(r.isError, String(trustLevel)).toBe(true)
      expect((r.payload as { status: string }).status, String(trustLevel)).toBe("invalid")
    }
    const after = await h.tool("get_friend", { friendId: owner.id })
    expect((after.payload as FriendRecord).trustLevel).toBe("family")
  })

  it("onboard_agent: an unknown trust level, or an empty name or agentId, is invalid and saves nothing (#217)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    for (const args of [
      { name: "Bot", agentId: "peer-x", trustLevel: "admin" },
      { name: "Bot", agentId: "peer-x", trustLevel: "" },
      {},
      { name: "Bot" },
      { agentId: "peer-x" },
      { name: "  ", agentId: "peer-x" },
    ]) {
      const r = await h.tool("onboard_agent", args)
      expect(r.isError, JSON.stringify(args)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(args)).toBe("invalid")
    }
    const all = await h.tool("list_friends", { kind: "agent" })
    expect(all.payload).toEqual([])
  })

  it("link_identity is marked destructive, since a merge deletes the orphan record (#218)", () => {
    const byName = Object.fromEntries(getToolSchemas().map((s) => [s.name, s])) as Record<string, { annotations?: { destructiveHint?: boolean } }>
    expect(byName.link_identity.annotations?.destructiveHint).toBe(true)
  })

  it("link_identity: an empty id or an unknown provider is invalid and links nothing (#218)", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    for (const args of [
      { provider: "", externalId: "" },
      { provider: "email-address", externalId: "" },
      { provider: "email-address", externalId: "   " },
      { provider: "", externalId: "x@example.com" },
      { provider: "fax-number", externalId: "555" },
    ]) {
      const r = await h.tool("link_identity", { friendId: owner.id, ...args })
      expect(r.isError, JSON.stringify(args)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(args)).toBe("invalid")
    }
    expect((await store.get(owner.id))?.externalIds).toEqual(owner.externalIds)
  })

  it("link_identity: links and merges, then resolves to the same friend", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const resolved = await h.tool("resolve_party", { provider: "aad", externalId: "x1", displayName: "S", channel: "teams" })
    const friendId = (resolved.payload as { friend: FriendRecord }).friend.id
    const linked = await h.tool("link_identity", { friendId, provider: "teams-conversation", externalId: "conv-1" })
    expect((linked.payload as { status: string }).status).toBe("linked")
    const reresolved = await h.tool("resolve_party", { provider: "teams-conversation", externalId: "conv-1", displayName: "S", channel: "teams" })
    expect((reresolved.payload as { friend: FriendRecord; created: boolean }).friend.id).toBe(friendId)
    expect((reresolved.payload as { created: boolean }).created).toBe(false)
  })

  it("unlink_identity: removes a linked identity", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    start(store)
    await h.tool("link_identity", { friendId: owner.id, provider: "teams-conversation", externalId: "conv-1" })
    const r = await h.tool("unlink_identity", { friendId: owner.id, provider: "teams-conversation", externalId: "conv-1" })
    expect((r.payload as { status: string }).status).toBe("unlinked")
  })

  it("onboard_agent: creates an agent peer (a2a string-encoded)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const r = await h.tool("onboard_agent", {
      name: "PeerBot",
      agentId: "peer-1",
      a2a: JSON.stringify({ cardUrl: "https://card" }),
    })
    const rec = r.payload as FriendRecord
    expect(rec.kind).toBe("agent")
    expect(rec.role).toBe("agent-peer")
    expect(rec.agentMeta?.a2a?.cardUrl).toBe("https://card")
  })

  it("onboard_agent: threads a string-encoded mailbox coord onto top-level agentMeta.mailbox", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const r = await h.tool("onboard_agent", {
      name: "PeerBot",
      agentId: "peer-1",
      mailbox: JSON.stringify({ repo: "/m/mailbox", selfOutboxAgentId: "agent-a" }),
    })
    const rec = r.payload as FriendRecord
    expect(rec.agentMeta?.mailbox).toEqual({ repo: "/m/mailbox", selfOutboxAgentId: "agent-a" })
  })

  // Bug A (MCP path): onboard_agent with no trustLevel passes undefined straight
  // through to upsertAgentPeer, so the safe (stranger) default must land.
  it("onboard_agent: defaults a cold peer to stranger when no trustLevel is given", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const r = await h.tool("onboard_agent", { name: "PeerBot", agentId: "peer-cold" })
    const rec = r.payload as FriendRecord
    expect(rec.trustLevel).toBe("stranger")
  })

  it("onboard_agent: an explicit trustLevel still wins over the stranger default", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const r = await h.tool("onboard_agent", { name: "PeerBot", agentId: "peer-acq", trustLevel: "acquaintance" })
    const rec = r.payload as FriendRecord
    expect(rec.trustLevel).toBe("acquaintance")
  })

  it("whoami: reports the machine owner self", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const r = await h.tool("whoami", {})
    // machineOwner depends on the OS user; assert the shape is present
    expect(r.payload).toHaveProperty("machineOwner")
    expect(r.isError).toBe(false)
  })

  it("channel_caps: returns capabilities for a channel", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const r = await h.tool("channel_caps", { channel: "teams" })
    expect((r.payload as { channel: string }).channel).toBe("teams")
    expect((r.payload as { supportsMarkdown: boolean }).supportsMarkdown).toBe(true)
  })

  it("channel_caps: a channel friends doesn't know answers unknown_channel, not the defaults (#225)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    for (const channel of ["temas", "", "toString", "__proto__"]) {
      const r = await h.tool("channel_caps", { channel })
      expect(r.isError, channel).toBe(true)
      expect((r.payload as { status: string }).status, channel).toBe("unknown_channel")
      expect((r.payload as { message: string }).message).toContain("teams")
    }
    const missing = await h.tool("channel_caps", {})
    expect((missing.payload as { message: string }).message).toMatch(/^channel is required: use one of cli, /)
  })

  it("share_profile: reports unsupported when no grant store is wired", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store) // server started WITHOUT a grants store
    const r = await h.tool("share_profile", { friendId: "x", toAgentId: "y", scope: "identity" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("unknown tool name: isError with the unknown_door status and an Unknown tool message", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const res = await h.call({ jsonrpc: "2.0", id: nextId(), method: "tools/call", params: { name: "no_such_tool", arguments: {} } })
    const result = res.result as { content: Array<{ text: string }>; isError: boolean }
    expect(result.isError).toBe(true)
    // The status is the stable code an agent matches; `error` keeps the text older clients read.
    expect(JSON.parse(result.content[0].text)).toEqual({
      ok: false,
      status: "unknown_door",
      message: "Unknown tool: no_such_tool. Call one of the tools tools/list names.",
      error: "Unknown tool: no_such_tool",
    })
  })

  it("a tool whose library fn throws is caught and returned as isError", async () => {
    const throwingStore: FriendStore = {
      async get() {
        throw new Error("boom")
      },
      async put() {},
      async delete() {},
      async findByExternalId() {
        return null
      },
      async listAll() {
        return []
      },
    }
    start(throwingStore)
    const res = await h.call({ jsonrpc: "2.0", id: nextId(), method: "tools/call", params: { name: "get_friend", arguments: { friendId: "x" } } })
    const result = res.result as { content: Array<{ text: string }>; isError: boolean }
    expect(result.isError).toBe(true)
    // A throw is the tool_failed status with the thrown message, so an agent can tell it from a tool's own outcome.
    expect(JSON.parse(result.content[0].text)).toEqual({ ok: false, status: "tool_failed", message: "boom" })
  })
})

describe("lifecycle", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  it("start is idempotent, stop is idempotent, and stop before start is safe", async () => {
    const server = createFriendsMcpServer({ store: makeStore(), stdin: h.stdin, stdout: h.stdout })
    server.stop() // safe before start
    server.start()
    server.start() // idempotent
    const res = await h.call({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    expect(res.id).toBe(1)
    server.stop()
    server.stop() // idempotent
    // After stop, the listener is removed — a further write produces no response.
    const beforeLen = h.parseAll().length
    h.writeContentLength({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    await flush()
    expect(h.parseAll().length).toBe(beforeLen)
  })
})

describe("coercion helpers", () => {
  it("coerceBool: true/'true' → true; everything else → false", () => {
    expect(coerceBool(true)).toBe(true)
    expect(coerceBool("true")).toBe(true)
    expect(coerceBool("false")).toBe(false)
    expect(coerceBool(false)).toBe(false)
    expect(coerceBool(undefined)).toBe(false)
  })

  it("coerceInt: number passthrough, string parse, undefined/null → undefined, NaN → undefined", () => {
    expect(coerceInt(5)).toBe(5)
    expect(coerceInt("7")).toBe(7)
    expect(coerceInt(undefined)).toBeUndefined()
    expect(coerceInt(null)).toBeUndefined()
    expect(coerceInt("not-a-number")).toBeUndefined()
  })

  it("coerceString: string passthrough else empty string", () => {
    expect(coerceString("x")).toBe("x")
    expect(coerceString(42)).toBe("")
    expect(coerceString(undefined)).toBe("")
  })

  it("coerceOptionalString: string passthrough else undefined", () => {
    expect(coerceOptionalString("x")).toBe("x")
    expect(coerceOptionalString(42)).toBeUndefined()
  })
})

describe("dispatch + server defensive branches", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  it("resolve_party defaults the displayName to 'Unknown' when absent", async () => {
    const store = makeStore()
    seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()
    const { payload } = await h.tool("resolve_party", { provider: "aad", externalId: "x1", channel: "teams" })
    expect((payload as { friend: FriendRecord }).friend.name).toBe("Unknown")
    server.stop()
  })

  it("list_friends returns [] when the store has no listAll", async () => {
    const noListAll: FriendStore = {
      async get() {
        return null
      },
      async put() {},
      async delete() {},
      async findByExternalId() {
        return null
      },
    }
    const server = createFriendsMcpServer({ store: noListAll, stdin: h.stdin, stdout: h.stdout })
    server.start()
    const { payload } = await h.tool("list_friends", {})
    expect(payload).toEqual([])
    server.stop()
  })

  it("upsert_group treats absent participants as an empty list", async () => {
    const store = makeStore()
    seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()
    const { payload } = await h.tool("upsert_group", { groupExternalId: "group:x;+;g1" })
    expect(payload).toEqual([])
    server.stop()
  })

  it("tools/call with no params is handled (defensive ?? fallbacks) as an unknown tool", async () => {
    const store = makeStore()
    seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()
    const res = await h.call({ jsonrpc: "2.0", id: nextId(), method: "tools/call" })
    const result = res.result as { content: Array<{ text: string }>; isError: boolean }
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain("Unknown tool")
    server.stop()
  })

  it("tools/call with params present but no name/arguments is handled as an unknown tool", async () => {
    const store = makeStore()
    seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()
    const res = await h.call({ jsonrpc: "2.0", id: nextId(), method: "tools/call", params: {} })
    const result = res.result as { content: Array<{ text: string }>; isError: boolean }
    expect(result.isError).toBe(true)
    server.stop()
  })
})

// ── SECURITY (finding 3, MEDIUM): the audit sink is wired into the LIVE dispatch
// path. Bug B's control-plane audit only lands end-to-end if the server threads a
// real AuditSink (+ actor/originSense) into set_trust / onboard_agent. Without this
// wiring the live trust mutations were silently unaudited. ──
describe("tools/call dispatch — control-plane audit wiring (finding 3)", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  function startAudited(store: FriendStore, audit: MemoryAuditSink, controlContext?: { actor?: string; originSense?: string }) {
    const server = createFriendsMcpServer({ store, audit, controlContext, stdin: h.stdin, stdout: h.stdout })
    server.start()
    return server
  }

  it("set_trust through dispatch writes exactly one audit record", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit)
    const r = await h.tool("set_trust", { friendId: owner.id, trustLevel: "friend" })
    expect((r.payload as { record: FriendRecord }).record.trustLevel).toBe("friend")
    const records = audit.list()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ action: "set_trust", targetId: owner.id, level: "friend" })
  })

  it("threads the supplied actor + originSense onto the audit record", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit, { actor: "operator-alias", originSense: "management" })
    await h.tool("set_trust", { friendId: owner.id, trustLevel: "acquaintance" })
    expect(audit.list()[0]).toMatchObject({ actor: "operator-alias", originSense: "management" })
  })

  it("defaults the actor to the agent (never the owner) on the stdio boundary when no controlContext is given (finding 3-A)", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit)
    await h.tool("set_trust", { friendId: owner.id, trustLevel: "friend" })
    const rec = audit.list()[0]
    // Tool calls come from the agent's model, so they are attributed to the agent, not to the owner.
    expect(rec.actor).toBe("agent:stdio")
    expect(rec.originSense).toBe("stdio")
  })

  it("onboard_agent with an explicit trust seat writes one audit record (live trust mutation)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit)
    // Pass an explicit a2a.did so the audit record's targetDid is resolvable (the bare
    // agentId is not surfaced by resolveAgentIdentity, mirroring set_trust semantics).
    const r = await h.tool("onboard_agent", {
      name: "PeerBot",
      agentId: "peer-acq",
      trustLevel: "acquaintance",
      a2a: JSON.stringify({ did: "did:key:zPeerAcq" }),
    })
    expect((r.payload as FriendRecord).trustLevel).toBe("acquaintance")
    const records = audit.list()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ action: "set_trust", level: "acquaintance" })
    // targetId is the freshly-minted record id; targetDid is the peer's durable did.
    expect(records[0].targetId).toBe((r.payload as FriendRecord).id)
    expect(records[0].targetDid).toBe("did:key:zPeerAcq")
  })

  it("onboard_agent audits the stored trust level and tells the owner to use set_trust when a raise is ignored (review item 4)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit)
    await h.tool("onboard_agent", { name: "PeerBot", agentId: "peer-r", trustLevel: "family", a2a: JSON.stringify({ did: "did:key:zOld" }) })
    await h.tool("onboard_agent", { name: "PeerBot", agentId: "peer-r", a2a: JSON.stringify({ did: "did:key:zNew" }) })
    const before = audit.list().length
    const r = await h.tool("onboard_agent", { name: "PeerBot", agentId: "peer-r", trustLevel: "family" })
    const payload = r.payload as FriendRecord & { trustRaiseIgnored?: boolean; note?: string }
    expect(payload.trustLevel).toBe("stranger")
    expect(payload.trustRaiseIgnored).toBe(true)
    expect(payload.note).toContain("set_trust")
    const records = audit.list()
    expect(records).toHaveLength(before + 1)
    expect(records[records.length - 1]).toMatchObject({ action: "set_trust", level: "stranger" })
  })

  it("onboard_agent trust seat omits targetDid when the peer carries no resolvable did (only a bare agentId)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit)
    const r = await h.tool("onboard_agent", { name: "PeerBot", agentId: "peer-nodid", trustLevel: "friend" })
    const records = audit.list()
    expect(records).toHaveLength(1)
    expect(records[0].targetId).toBe((r.payload as FriendRecord).id)
    // No identity.did / a2a.did hint → targetDid is absent (the ?:{} false arm).
    expect(records[0].targetDid).toBeUndefined()
  })

  it("onboard_agent WITHOUT an explicit trust seat does NOT audit (cold contact is the safe default, not an owner trust decision)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit)
    await h.tool("onboard_agent", { name: "PeerBot", agentId: "peer-cold" })
    expect(audit.list()).toHaveLength(0)
  })

  it("set_trust through dispatch with NO audit sink wired is a clean no-op (back-compat)", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()
    const r = await h.tool("set_trust", { friendId: owner.id, trustLevel: "friend" })
    expect((r.payload as { record: FriendRecord }).record.trustLevel).toBe("friend")
    server.stop()
  })

  it("a not_found set_trust writes no audit record (audit fires only on a real mutation)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    startAudited(store, audit)
    const r = await h.tool("set_trust", { friendId: "missing", trustLevel: "friend" })
    expect(r.isError).toBe(true)
    expect(audit.list()).toHaveLength(0)
  })
})

// ── connect_to dispatch (p11 inc2, brick 8) — the management-sense control plane ──
// The stdio path is owner-only ⇒ a `local` management sense (controlContext.senseType
// ?? "local"), so the gate COMMITS; a network transport that constructs the server with
// controlContext.senseType = "open" (or "closed") drives the downgrade / membership path.
describe("tools/call dispatch — connect_to (p11 inc2)", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  function start(store: FriendStore, audit?: MemoryAuditSink, controlContext?: { actor?: string; originSense?: string; senseType?: "open" | "closed" | "local" | "internal"; membership?: { decision: string } }) {
    const server = createFriendsMcpServer({ store, audit, controlContext, stdin: h.stdin, stdout: h.stdout })
    server.start()
    return server
  }

  it("an unknown trust level is invalid and links nothing (#217)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit)
    for (const trustLevel of ["bogus", ""]) {
      const r = await h.tool("connect_to", { agentId: "peer-bogus", trustLevel })
      expect(r.isError).toBe(true)
      expect((r.payload as { status: string }).status).toBe("invalid")
    }
    expect(await store.findByExternalId("a2a-agent", "peer-bogus")).toBeNull()
    expect(audit.list()).toEqual([])
  })

  it("default stdio path (no controlContext) gets a LOCAL management sense → COMMITS, links + audits action:'connect'", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit)
    const r = await h.tool("connect_to", { agentId: "peer-1", name: "Peer One" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; status: string; record: FriendRecord }
    expect(payload.ok).toBe(true)
    expect(payload.status).toBe("connected")
    expect(payload.record.trustLevel).toBe("stranger") // links at stranger unless the owner confirms more
    const records = audit.list()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ action: "connect", level: "stranger", originSense: "stdio", actor: "agent:stdio" })
  })

  it("links as family only with the owner's explicit confirmation", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store, new MemoryAuditSink())
    const refused = await h.tool("connect_to", { agentId: "peer-1", name: "Peer One", trustLevel: "family" })
    expect(refused.isError).toBe(true)
    expect((refused.payload as { status: string }).status).toBe("invalid")
    expect(await store.findByExternalId("a2a-agent", "peer-1")).toBeNull()
    const allowed = await h.tool("connect_to", { agentId: "peer-1", name: "Peer One", trustLevel: "family", operatorConfirmed: true })
    expect(allowed.isError).toBe(false)
    expect((allowed.payload as { record: FriendRecord }).record.trustLevel).toBe("family")
  })

  it("honors an explicit trustLevel arg on the link", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit)
    const r = await h.tool("connect_to", { agentId: "peer-2", trustLevel: "friend" })
    const payload = r.payload as { ok: boolean; record: FriendRecord }
    expect(payload.record.trustLevel).toBe("friend")
    expect((audit.list()[0] as ControlPlaneAuditRecord).level).toBe("friend")
  })

  it("an injected senseType:'open' controlContext yields the DOWNGRADED result (isError true), NO link, NO audit", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit, { senseType: "open" })
    const r = await h.tool("connect_to", { agentId: "peer-3" })
    expect(r.isError).toBe(true)
    const payload = r.payload as { ok: boolean; status: string; downgrade?: { decision: string; reason: string } }
    expect(payload.ok).toBe(false)
    expect(payload.status).toBe("downgraded")
    expect(payload.downgrade).toEqual({ decision: "downgrade", reason: "open_sense_needs_confirmation" })
    expect(audit.list()).toHaveLength(0)
  })

  it("an injected senseType:'closed' WITHOUT a family membership downgrades (closed_sense_not_member)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit, { senseType: "closed" })
    const r = await h.tool("connect_to", { agentId: "peer-4" })
    expect(r.isError).toBe(true)
    const payload = r.payload as { ok: boolean; status: string; downgrade?: { reason: string } }
    expect(payload.status).toBe("downgraded")
    expect(payload.downgrade?.reason).toBe("closed_sense_not_member")
    expect(audit.list()).toHaveLength(0)
  })

  it("an injected senseType:'closed' WITH a family_same_account membership COMMITS", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit, { senseType: "closed", membership: { decision: "family_same_account" } })
    const r = await h.tool("connect_to", { agentId: "peer-5", name: "Peer Five" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; status: string }
    expect(payload.ok).toBe(true)
    expect(payload.status).toBe("connected")
    expect(audit.list()).toHaveLength(1)
  })

  it("a bare name with no record hit → needs_handle_or_introduction (isError true), NO audit", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit)
    const r = await h.tool("connect_to", { name: "Nobody Known" })
    expect(r.isError).toBe(true)
    const payload = r.payload as { ok: boolean; status: string }
    expect(payload.ok).toBe(false)
    expect(payload.status).toBe("needs_handle_or_introduction")
    expect(audit.list()).toHaveLength(0)
  })

  it("a trust level that isn't text is invalid on onboard_agent and connect_to, and saves nothing (#217 review)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const onboard = await h.tool("onboard_agent", { name: "Bot", agentId: "peer-1", trustLevel: 5 })
    expect((onboard.payload as { status: string }).status).toBe("invalid")
    const connect = await h.tool("connect_to", { agentId: "peer-2", trustLevel: 5 })
    expect((connect.payload as { status: string }).status).toBe("invalid")
    expect(await store.findByExternalId("a2a-agent", "peer-1")).toBeNull()
    expect(await store.findByExternalId("a2a-agent", "peer-2")).toBeNull()
  })

  it("onboard_agent saves the name and agentId without surrounding spaces (#217 review)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    await h.tool("onboard_agent", { name: " Bot ", agentId: " peer-ws " })
    const saved = await store.findByExternalId("a2a-agent", "peer-ws")
    expect(saved?.name).toBe("Bot")
  })

  it("a bare name that two agents share → needs_handle_or_introduction, links neither (#217)", async () => {
    const store = makeStore()
    seedOwner(store)
    const audit = new MemoryAuditSink()
    start(store, audit)
    await h.tool("onboard_agent", { name: "Twin", agentId: "twin-a" })
    await h.tool("onboard_agent", { name: "Twin", agentId: "twin-b" })
    const r = await h.tool("connect_to", { name: "twin" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("needs_handle_or_introduction")
    expect((await store.findByExternalId("a2a-agent", "twin-a"))?.trustLevel).toBe("stranger")
    expect((await store.findByExternalId("a2a-agent", "twin-b"))?.trustLevel).toBe("stranger")
    expect(audit.list()).toHaveLength(0)
  })

  it("a did arg is threaded to the library (a did with no record → needs_handle_or_introduction)", async () => {
    const store = makeStore()
    seedOwner(store)
    start(store)
    const r = await h.tool("connect_to", { did: "did:key:zUnknownPeer" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("needs_handle_or_introduction")
  })

  it("works with NO audit sink wired (the link is made; no audit appended)", async () => {
    const store = makeStore()
    seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()
    const r = await h.tool("connect_to", { agentId: "peer-nosink" })
    expect(r.isError).toBe(false)
    expect((r.payload as { ok: boolean }).ok).toBe(true)
    server.stop()
  })
})

// ── Cross-agent moat dispatch (N11 + N12) ──

function makeGrantStore(initial: ShareGrant[] = []): GrantStore {
  const grants = new Map<string, ShareGrant>()
  for (const g of initial) grants.set(g.id, g)
  return {
    async get(id) {
      return grants.get(id) ?? null
    },
    async put(id, grant) {
      grants.set(id, grant)
    },
    async delete(id) {
      grants.delete(id)
    },
    async listAll() {
      return Array.from(grants.values())
    },
  }
}

describe("moat tools/call dispatch", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  function start(store: FriendStore, grants?: GrantStore) {
    const server = createFriendsMcpServer({ store, grants, stdin: h.stdin, stdout: h.stdout })
    server.start()
    return server
  }

  function friendOf(overrides: Partial<FriendRecord> = {}): FriendRecord {
    return {
      id: "subj-1",
      name: "Jordan",
      role: "friend",
      trustLevel: "friend",
      connections: [],
      externalIds: [{ provider: "aad" as IdentityProvider, externalId: "jordan-aad", linkedAt: NOW }],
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

  it("resolve_room: returns members carrying the group id with trust + knownVia", async () => {
    const store = makeStore([
      friendOf({
        id: "m-1",
        name: "Alice",
        trustLevel: "acquaintance",
        externalIds: [
          { provider: "aad", externalId: "alice", linkedAt: NOW },
          { provider: "aad", externalId: "group:proj;+;g1", linkedAt: NOW },
        ],
      }),
    ])
    start(store)
    const r = await h.tool("resolve_room", { groupExternalId: "group:proj;+;g1" })
    const view = r.payload as { groupExternalId: string; members: Array<{ friend: { name: string }; knownVia: string }> }
    expect(view.members).toHaveLength(1)
    expect(view.members[0].friend.name).toBe("Alice")
    expect(view.members[0].knownVia).toBe("direct")
  })

  it("resolve_room: rejects blank groupExternalId as invalid and unknown groupExternalId as not_found (#215)", async () => {
    const store = makeStore([friendOf()])
    start(store)

    const blank = await h.tool("resolve_room", { groupExternalId: "   " })
    expect(blank.isError).toBe(true)
    expect((blank.payload as { status: string; message: string }).status).toBe("invalid")
    expect((blank.payload as { message: string }).message).toContain("groupExternalId")

    const unknown = await h.tool("resolve_room", { groupExternalId: "group:does-not-exist;+;g9" })
    expect(unknown.isError).toBe(true)
    expect((unknown.payload as { status: string }).status).toBe("not_found")
  })

  it("share_profile: reports unsupported with no grant store", async () => {
    const store = makeStore([friendOf()])
    start(store) // no grants
    const r = await h.tool("share_profile", { friendId: "subj-1", toAgentId: "agent-2", scope: "identity" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("share_profile: rejects an unrecognized scope", async () => {
    const store = makeStore([friendOf()])
    start(store, makeGrantStore())
    const r = await h.tool("share_profile", { friendId: "subj-1", toAgentId: "agent-2", scope: "everything" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("invalid")
  })

  it("share_profile: produces an envelope when consent is satisfied (identity via an explicit grant)", async () => {
    // The self (owner) is family; the recipient agent is a friend holding an identity grant.
    const store = makeStore([
      ownerRecord(),
      friendOf(),
      {
        ...friendOf(),
        id: "rec-1",
        name: "Peer",
        role: "agent-peer",
        kind: "agent",
        externalIds: [{ provider: "a2a-agent", externalId: "agent-2", linkedAt: NOW }],
      },
    ])
    start(store, makeGrantStore([{ id: "g-id", subjectKey: "subj-1", recipientAgentId: "agent-2", scope: "identity", grantedAt: NOW }]))
    const r = await h.tool("share_profile", { friendId: "subj-1", toAgentId: "agent-2", scope: "identity" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; envelope: { subject: { displayName: string }; fromAgentId: string } }
    expect(payload.ok).toBe(true)
    expect(payload.envelope.subject.displayName).toBe("Jordan")
    // self identity came from whoami → the owner's friend id.
    expect(payload.envelope.fromAgentId).toBe("owner-1")
  })

  it("share_profile: returns ok:false no_consent when the policy refuses", async () => {
    const store = makeStore([ownerRecord(), friendOf()]) // recipient unknown → stranger
    start(store, makeGrantStore())
    const r = await h.tool("share_profile", { friendId: "subj-1", toAgentId: "unknown", scope: "identity" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_consent")
  })

  it("share_profile: refuses with no_self when whoami resolves no self instead of emitting empty fromAgentId (#224)", async () => {
    // No owner record and no family friend → whoami returns no self → refused as no_self.
    const store = makeStore([
      friendOf(), // subject at friend trust (not family, externalId not local)
      {
        ...friendOf(),
        id: "rec-1",
        name: "Peer",
        role: "agent-peer",
        kind: "agent",
        externalIds: [{ provider: "a2a-agent", externalId: "agent-2", linkedAt: NOW }],
      },
    ])
    start(store, makeGrantStore([{ id: "g-id", subjectKey: "subj-1", recipientAgentId: "agent-2", scope: "identity", grantedAt: NOW }]))
    const r = await h.tool("share_profile", { friendId: "subj-1", toAgentId: "agent-2", scope: "identity" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_self")
  })

  it("import_profile: imports an envelope into an existing party", async () => {
    const store = makeStore([friendOf({ trustLevel: "acquaintance" })])
    start(store)
    const envelope = {
      subject: { externalIds: [{ provider: "aad", externalId: "jordan-aad", linkedAt: NOW }], displayName: "Jordan" },
      fromAgentId: "source",
      scope: "notes:safe",
      notes: [{ key: "role", value: "PM" }],
      issuedAt: NOW,
    }
    const r = await h.tool("import_profile", { envelope, fromAgentId: "source", trustOfSource: "friend" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; status: string; record: FriendRecord }
    expect(payload.status).toBe("imported")
    expect(payload.record.importedNotes?.[senderFor("source").did].role.value).toBe("PM")
  })

  it("import_profile: accepts a string-encoded envelope", async () => {
    const store = makeStore([friendOf({ trustLevel: "acquaintance" })])
    start(store)
    const envelope = JSON.stringify({
      subject: { externalIds: [{ provider: "aad", externalId: "jordan-aad", linkedAt: NOW }], displayName: "Jordan" },
      fromAgentId: "source",
      scope: "identity",
      issuedAt: NOW,
    })
    const r = await h.tool("import_profile", { envelope, fromAgentId: "source", trustOfSource: "friend" })
    expect(r.isError).toBe(false)
    expect((r.payload as { status: string }).status).toBe("imported")
  })

  it("import_profile: rejects a missing/malformed envelope", async () => {
    const store = makeStore()
    start(store)
    const missing = await h.tool("import_profile", { fromAgentId: "source", trustOfSource: "friend" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("invalid")
    const malformed = await h.tool("import_profile", { envelope: "{bad json", fromAgentId: "source", trustOfSource: "friend" })
    expect(malformed.isError).toBe(true)
    expect((malformed.payload as { status: string }).status).toBe("invalid")
  })

  it("import_profile: an envelope with no subject ids, or no source agent, is invalid (#222)", async () => {
    const store = makeStore([friendOf({ trustLevel: "acquaintance" })])
    start(store)
    for (const envelope of [{}, { subject: {} }, { subject: { externalIds: "aad" } }, { subject: { externalIds: [{}] } }]) {
      const r = await h.tool("import_profile", { envelope, fromAgentId: "source", trustOfSource: "friend" })
      expect(r.isError).toBe(true)
      expect((r.payload as { status: string }).status).toBe("invalid")
    }
    const good = {
      subject: { externalIds: [{ provider: "aad", externalId: "jordan-aad", linkedAt: NOW }], displayName: "Jordan" },
      fromAgentId: "source",
      scope: "identity",
      issuedAt: NOW,
    }
    // An unsigned envelope names no sender, so nothing is imported.
    const anonymous = await h.tool("import_profile", { envelope: good })
    expect(anonymous.isError).toBe(true)
    expect((anonymous.payload as { status: string }).status).toBe("unauthenticated")
    for (const payload of [{ notes: [{ key: "__proto__", value: "v" }] }, { notes: { length: 1 } }, { notes: [null] }, { notes: "abc" }, { notes: [{ key: "k" }] }, { outcomes: {} }]) {
      const r = await h.tool("import_profile", { envelope: { ...good, scope: "notes:safe", ...payload }, fromAgentId: "source", trustOfSource: "friend" })
      expect(r.isError, JSON.stringify(payload)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(payload)).toBe("invalid")
    }
  })

  it("grant_share: an expiresAt that isn't a date is invalid and mints nothing (#222)", async () => {
    const grants = makeGrantStore()
    start(makeStore([friendOf()]), grants)
    for (const expiresAt of ["", "never", 1, "1", "2001", "foo 2099", "2027-13-01"]) {
      const r = await h.tool("grant_share", { subjectKey: "subj-1", recipientAgentId: "agent-2", scope: "identity", expiresAt })
      expect(r.isError, String(expiresAt)).toBe(true)
      expect((r.payload as { status: string }).status, String(expiresAt)).toBe("invalid")
    }
    expect(await grants.listAll()).toEqual([])
  })

  it("revoke_share: a grant id that climbs out of _grants is invalid and writes no grant (#222)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-revoke-"))
    try {
      const friendsDir = join(dir, "friends")
      const store = new FileFriendStore(friendsDir)
      const owner = ownerRecord()
      await store.put(owner.id, owner)
      const grants = new FileGrantStore(grantsDirFor(friendsDir))
      start(store, grants)
      const r = await h.tool("revoke_share", { grantId: `../${owner.id}` })
      expect(r.isError).toBe(true)
      expect((r.payload as { status: string }).status).toBe("invalid")
      expect(readdirSync(grantsDirFor(friendsDir))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("import_profile: surfaces an untrusted_source refusal as isError", async () => {
    const store = makeStore([friendOf()])
    start(store)
    const envelope = {
      subject: { externalIds: [{ provider: "aad", externalId: "jordan-aad", linkedAt: NOW }], displayName: "Jordan" },
      fromAgentId: "source",
      scope: "identity",
      issuedAt: NOW,
    }
    const r = await h.tool("import_profile", { envelope, fromAgentId: "source", trustOfSource: "stranger" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("untrusted_source")
  })

  it("grant_share / list_shares / revoke_share: full consent lifecycle", async () => {
    const store = makeStore([friendOf()])
    const grants = makeGrantStore()
    start(store, grants)

    const granted = await h.tool("grant_share", { subjectFriendId: "subj-1", recipientAgentId: "agent-2", scope: "notes:safe" })
    expect(granted.isError).toBe(false)
    const grantId = (granted.payload as ShareGrant).id
    expect(grantId).toBeTruthy()

    const listed = await h.tool("list_shares", { subjectFriendId: "subj-1" })
    const all = listed.payload as Array<{ id: string; effective: boolean }>
    expect(all).toHaveLength(1)
    expect(all[0].effective).toBe(true)

    const effectiveOnly = await h.tool("list_shares", { effectiveOnly: "true" })
    expect((effectiveOnly.payload as unknown[]).length).toBe(1)

    const revoked = await h.tool("revoke_share", { grantId })
    expect(revoked.isError).toBe(false)
    expect((revoked.payload as { status: string }).status).toBe("revoked")

    const afterRevoke = await h.tool("list_shares", { effectiveOnly: "true" })
    expect((afterRevoke.payload as unknown[]).length).toBe(0)
  })

  it("grant_share: rejects an unrecognized scope", async () => {
    const store = makeStore([friendOf()])
    start(store, makeGrantStore())
    const r = await h.tool("grant_share", { subjectFriendId: "subj-1", recipientAgentId: "agent-2", scope: "bogus" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("invalid")
  })

  it("Fork D: grant_share mints via the NEW arg name subjectKey", async () => {
    const store = makeStore([friendOf()])
    start(store, makeGrantStore())
    const r = await h.tool("grant_share", { subjectKey: "subj-1", recipientAgentId: "agent-2", scope: "notes:safe" })
    expect(r.isError).toBe(false)
    const grant = r.payload as ShareGrant
    expect(grant.id).toBeTruthy()
    expect(grant.subjectKey).toBe("subj-1")
  })

  it("Fork D: grant_share STILL mints via the OLD arg name subjectFriendId (seam b)", async () => {
    const store = makeStore([friendOf()])
    start(store, makeGrantStore())
    const r = await h.tool("grant_share", { subjectFriendId: "subj-1", recipientAgentId: "agent-2", scope: "notes:safe" })
    expect(r.isError).toBe(false)
    const grant = r.payload as ShareGrant
    expect(grant.id).toBeTruthy()
    // The persisted grant carries the new field name regardless of which arg minted it.
    expect(grant.subjectKey).toBe("subj-1")
  })

  it("Fork D: grant_share with a mission scope keyed by missionKey", async () => {
    const store = makeStore([friendOf()])
    const grants = makeGrantStore()
    start(store, grants)
    const r = await h.tool("grant_share", { subjectKey: "PROJ-1234", recipientAgentId: "agent-2", scope: "mission" })
    expect(r.isError).toBe(false)
    expect((r.payload as ShareGrant).subjectKey).toBe("PROJ-1234")
    expect((r.payload as ShareGrant).scope).toBe("mission")
    // list_shares filters by the new subjectKey arg too.
    const listed = await h.tool("list_shares", { subjectKey: "PROJ-1234" })
    expect((listed.payload as ShareGrant[]).map((g) => g.id)).toEqual([(r.payload as ShareGrant).id])
  })

  it("grant_share: carries an explicit expiresAt", async () => {
    const store = makeStore([friendOf()])
    start(store, makeGrantStore())
    const r = await h.tool("grant_share", {
      subjectFriendId: "subj-1",
      recipientAgentId: "agent-2",
      scope: "notes:all",
      expiresAt: "2999-01-01T00:00:00.000Z",
    })
    expect((r.payload as ShareGrant).expiresAt).toBe("2999-01-01T00:00:00.000Z")
  })

  it("revoke_share: not_found surfaces as isError", async () => {
    const store = makeStore()
    start(store, makeGrantStore())
    const r = await h.tool("revoke_share", { grantId: "ghost" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("not_found")
  })

  it("grant_share / revoke_share / list_shares: all report unsupported with no grant store", async () => {
    const store = makeStore([friendOf()])
    start(store) // no grants
    for (const [tool, args] of [
      ["grant_share", { subjectFriendId: "subj-1", recipientAgentId: "agent-2", scope: "identity" }],
      ["revoke_share", { grantId: "g-1" }],
      ["list_shares", {}],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await h.tool(tool, args)
      expect(r.isError).toBe(true)
      expect((r.payload as { status: string }).status).toBe("unsupported")
    }
  })
})

// ── Mission ledger tools/call dispatch (brick 3) ──

function makeMissionStore(initial: MissionRecord[] = []): MissionStore {
  const missions = new Map<string, MissionRecord>()
  for (const m of initial) missions.set(m.id, m)
  return {
    async get(id) {
      return missions.get(id) ?? null
    },
    async put(id, mission) {
      missions.set(id, mission)
    },
    async delete(id) {
      missions.delete(id)
    },
    async findByMissionKey(missionKey) {
      for (const m of missions.values()) {
        if (m.missionKey === missionKey) return m
      }
      return null
    },
    async listAll() {
      return Array.from(missions.values())
    },
  }
}

function missionOf(overrides: Partial<MissionRecord> = {}): MissionRecord {
  return {
    id: "m-1",
    missionKey: "PROJ-1234",
    title: "Ship it",
    status: "active",
    participants: [],
    outcomes: [],
    learnings: {},
    createdAt: NOW,
    updatedAt: NOW,
    schemaVersion: 1,
    ...overrides,
  }
}

describe("mission tools/call dispatch", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  function start(store: FriendStore, grants?: GrantStore, missions?: MissionStore) {
    const server = createFriendsMcpServer({ store, grants, missions, stdin: h.stdin, stdout: h.stdout })
    server.start()
    return server
  }

  function ownerStore(): FriendStore {
    return makeStore([ownerRecord()])
  }

  // ── record_mission ──

  it("record_mission: reports unsupported with no mission store", async () => {
    start(ownerStore())
    const r = await h.tool("record_mission", { missionKey: "PROJ-1234" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("record_mission: creates a mission via recordMission (learnings string-encoded)", async () => {
    const missions = makeMissionStore()
    start(ownerStore(), undefined, missions)
    const r = await h.tool("record_mission", {
      missionKey: "PROJ-1234",
      title: "Ship it",
      learnings: JSON.stringify([{ key: "gotcha", value: "rebase", shareable: true }]),
    })
    expect(r.isError).toBe(false)
    const rec = r.payload as MissionRecord
    expect(rec.missionKey).toBe("PROJ-1234")
    expect(rec.learnings.gotcha.value).toBe("rebase")
    expect(rec.learnings.gotcha.shareable).toBe(true)
  })

  it("record_mission: upserts an existing mission and threads participants/outcomes/status", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions)
    const r = await h.tool("record_mission", {
      missionKey: "PROJ-1234",
      status: "succeeded",
      participants: JSON.stringify([{ agentId: "agent-b" }]),
      outcomes: JSON.stringify([{ missionId: "ext-1", result: "success" }]),
    })
    const rec = r.payload as MissionRecord
    expect(rec.id).toBe("m-1")
    expect(rec.status).toBe("succeeded")
    expect(rec.participants.map((p) => p.agentId)).toEqual(["agent-b"])
    expect(rec.outcomes).toHaveLength(1)
  })

  it("record_mission: a status, list or key it couldn't save is invalid and changes nothing (#224)", async () => {
    const missions = makeMissionStore([missionOf({ status: "succeeded" })])
    start(ownerStore(), undefined, missions)
    for (const args of [
      { missionKey: "PROJ-1234", status: "bogus" },
      { missionKey: "" },
      { missionKey: "  " },
      { missionKey: "PROJ-1234", learnings: "{not json" },
      { missionKey: "PROJ-1234", learnings: { key: "k", value: "v" } },
      { missionKey: "PROJ-1234", learnings: [{ key: "k" }] },
      { missionKey: "PROJ-1234", participants: [{ name: "no agent id" }] },
      { missionKey: "PROJ-1234", participants: [{ agentId: 5 }] },
      { missionKey: "PROJ-1234", participants: [{ agentId: "a", agentName: 5 }] },
      { missionKey: "PROJ-1234", participants: [{ agentId: "" }] },
      { missionKey: "PROJ-1234", learnings: [{ key: "k", value: "v", shareable: "yes" }] },
      { missionKey: "PROJ-1234", status: 5 },
      { missionKey: "PROJ-1234", learnings: [{ key: "__proto__", value: "v" }] },
      { missionKey: "PROJ-1234", outcomes: [{ missionId: "x", result: "great" }] },
      { missionKey: "PROJ-1234", outcomes: "[" },
    ]) {
      const r = await h.tool("record_mission", args)
      expect(r.isError, JSON.stringify(args)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(args)).toBe("invalid")
    }
    const kept = await missions.get("m-1")
    expect(kept?.status).toBe("succeeded")
    expect(kept?.learnings).toEqual(missionOf().learnings)
    expect(await missions.listAll()).toHaveLength(1)
    const named = await h.tool("record_mission", { missionKey: "PROJ-1234", status: null, participants: [{ agentName: "Bot" }, { agentName: "Ada" }], learnings: [{ key: "k", value: "v", shareable: true }] })
    expect(named.isError).toBe(false)
    expect((named.payload as MissionRecord).status).toBe("succeeded")
    expect((named.payload as MissionRecord).participants).toEqual([{ agentName: "Bot" }, { agentName: "Ada" }])
    expect((await missions.get("m-1"))?.participants).toEqual([{ agentName: "Bot" }, { agentName: "Ada" }])
  })

  // ── get_mission ──

  it("get_mission: reports unsupported with no mission store", async () => {
    start(ownerStore())
    const r = await h.tool("get_mission", { missionId: "m-1" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("get_mission: returns the record by local UUID id", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions)
    const r = await h.tool("get_mission", { missionId: "m-1" })
    expect(r.isError).toBe(false)
    expect((r.payload as MissionRecord).missionKey).toBe("PROJ-1234")
  })

  it("get_mission: not-found surfaces as isError", async () => {
    const missions = makeMissionStore()
    start(ownerStore(), undefined, missions)
    const r = await h.tool("get_mission", { missionId: "ghost" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("not_found")
  })

  it("get_mission: path traversal missionId returns not_found and never reads a friend file (#224)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-m-escape-"))
    try {
      const store = new FileFriendStore(join(dir, "friends"))
      const owner = ownerRecord()
      await store.put(owner.id, owner)
      const missions = new FileMissionStore(join(dir, "friends", "_missions"))
      start(store, undefined, missions)
      const escaped = await h.tool("get_mission", { missionId: `../${owner.id}` })
      expect(escaped.isError).toBe(true)
      expect((escaped.payload as { status: string }).status).toBe("not_found")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("record_mission and get_mission: corrupt mission file returns tool_failed and never forks a duplicate (#224)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-mcp-m-corrupt-"))
    try {
      const friendsDir = join(dir, "friends")
      const store = new FileFriendStore(friendsDir)
      const missionsDir = join(friendsDir, "_missions")
      const missions = new FileMissionStore(missionsDir)
      await store.put("owner-1", ownerRecord())
      start(store, undefined, missions)

      const created = await h.tool("record_mission", { missionKey: "PROJ-99", title: "Original" })
      expect(created.isError).toBe(false)
      const id = (created.payload as MissionRecord).id

      // Corrupt the mission file on disk.
      writeFileSync(join(missionsDir, `${id}.json`), "{corrupt")

      const got = await h.tool("get_mission", { missionId: id })
      expect(got.isError).toBe(true)
      expect((got.payload as { status: string }).status).toBe("tool_failed")

      const listed = await h.tool("list_missions", {})
      expect(listed.isError).toBe(true)
      expect((listed.payload as { status: string }).status).toBe("tool_failed")

      const recordedAgain = await h.tool("record_mission", { missionKey: "PROJ-99", status: "succeeded" })
      expect(recordedAgain.isError).toBe(true)
      expect((recordedAgain.payload as { status: string }).status).toBe("tool_failed")
      // No duplicate mission file was created.
      expect(readdirSync(missionsDir)).toEqual([`${id}.json`])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── list_missions ──

  it("list_missions: reports unsupported with no mission store", async () => {
    start(ownerStore())
    const r = await h.tool("list_missions", {})
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("list_missions: lists all, optionally limited, and rejects negative/bad limit (#215)", async () => {
    const missions = makeMissionStore([
      missionOf({ id: "m-1", missionKey: "K1" }),
      missionOf({ id: "m-2", missionKey: "K2" }),
    ])
    start(ownerStore(), undefined, missions)
    const all = await h.tool("list_missions", {})
    expect((all.payload as MissionRecord[]).length).toBe(2)
    const limited = await h.tool("list_missions", { limit: "1" })
    expect((limited.payload as MissionRecord[]).length).toBe(1)
    const badLimit = await h.tool("list_missions", { limit: -1 })
    expect(badLimit.isError).toBe(true)
    expect((badLimit.payload as { status: string }).status).toBe("invalid")
  })

  // ── share_mission ──

  it("share_mission: reports unsupported when no mission store is wired", async () => {
    start(ownerStore(), makeGrantStore()) // grants but no missions
    const r = await h.tool("share_mission", { missionId: "m-1", toAgentId: "agent-b", scope: "mission" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string; message: string }).status).toBe("unsupported")
    expect((r.payload as { message: string }).message).toContain("no mission store")
  })

  it("share_mission: reports missing grant store accurately when only grants is absent (#224)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions) // missions but no grants
    const r = await h.tool("share_mission", { missionId: "m-1", toAgentId: "agent-b", scope: "mission" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string; message: string }).status).toBe("unsupported")
    expect((r.payload as { message: string }).message).toContain("no grant store")
  })

  it("share_mission: rejects an unrecognized scope", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), makeGrantStore(), missions)
    const r = await h.tool("share_mission", { missionId: "m-1", toAgentId: "agent-b", scope: "everything" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("invalid")
  })

  it("share_mission: no_consent for a mission scope with no grant (self from whoami)", async () => {
    const missions = makeMissionStore([missionOf()])
    // owner is family → whoami resolves self; recipient unknown → stranger; mission needs a grant.
    start(ownerStore(), makeGrantStore(), missions)
    const r = await h.tool("share_mission", { missionId: "m-1", toAgentId: "agent-b", scope: "mission" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_consent")
  })

  it("share_mission: refuses with no_self when whoami resolves no self instead of emitting empty fromAgentId (#224)", async () => {
    // No owner/family record → whoami returns no self → refused as no_self.
    const missions = makeMissionStore([missionOf({ learnings: { g: { value: "v", savedAt: NOW, shareable: true } } })])
    const store = makeStore([
      {
        ...ownerRecord(),
        id: "rec-1",
        name: "Peer",
        role: "agent-peer",
        kind: "agent",
        trustLevel: "friend",
        externalIds: [{ provider: "a2a-agent", externalId: "agent-b", linkedAt: NOW }], // not a local owner
      },
    ])
    const grants = makeGrantStore([
      { id: "g-1", subjectKey: "PROJ-1234", recipientAgentId: "agent-b", scope: "mission", grantedAt: NOW },
    ])
    start(store, grants, missions)
    const r = await h.tool("share_mission", { missionId: "m-1", toAgentId: "agent-b", scope: "mission" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_self")
  })

  it("share_mission: prefers self DID / a2a-agent id over local uuid for fromAgentId (#224)", async () => {
    const missions = makeMissionStore([missionOf({ learnings: { g: { value: "v", savedAt: NOW, shareable: true } } })])
    const store = makeStore([
      {
        ...ownerRecord(),
        kind: "agent",
        agentMeta: { bundleName: "Self", familiarity: 0, sharedMissions: [], outcomes: [], identity: { did: "did:key:zSelfDid" } },
      },
      {
        ...ownerRecord(),
        id: "rec-1",
        name: "Peer",
        role: "agent-peer",
        kind: "agent",
        trustLevel: "friend",
        externalIds: [{ provider: "a2a-agent", externalId: "agent-b", linkedAt: NOW }],
      },
    ])
    const grants = makeGrantStore([
      { id: "g-1", subjectKey: "PROJ-1234", recipientAgentId: "agent-b", scope: "mission", grantedAt: NOW },
    ])
    start(store, grants, missions)
    const r = await h.tool("share_mission", { missionId: "m-1", toAgentId: "agent-b", scope: "mission" })
    expect(r.isError).toBe(false)
    expect((r.payload as { envelope: { fromAgentId: string } }).envelope.fromAgentId).toBe("did:key:zSelfDid")
  })

  it("share_mission: produces an envelope when a mission grant is present (self from whoami)", async () => {
    const missions = makeMissionStore([missionOf({ learnings: { g: { value: "v", savedAt: NOW, shareable: true } } })])
    const store = makeStore([
      ownerRecord(),
      {
        ...ownerRecord(),
        id: "rec-1",
        name: "Peer",
        role: "agent-peer",
        kind: "agent",
        trustLevel: "friend",
        externalIds: [{ provider: "a2a-agent", externalId: "agent-b", linkedAt: NOW }],
      },
    ])
    const grants = makeGrantStore([
      { id: "g-1", subjectKey: "PROJ-1234", recipientAgentId: "agent-b", scope: "mission", grantedAt: NOW },
    ])
    start(store, grants, missions)
    const r = await h.tool("share_mission", { missionId: "m-1", toAgentId: "agent-b", scope: "mission" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; envelope: { subject: { missionKey: string }; fromAgentId: string; learnings: unknown[] } }
    expect(payload.ok).toBe(true)
    expect(payload.envelope.subject.missionKey).toBe("PROJ-1234")
    // self id came from whoami → the owner's friend id.
    expect(payload.envelope.fromAgentId).toBe("owner-1")
    expect(payload.envelope.learnings).toHaveLength(1)
  })

  // ── import_mission ──

  it("import_mission: reports unsupported with no mission store", async () => {
    start(ownerStore())
    const envelope = { subject: { missionKey: "PROJ-1234", title: "T" }, fromAgentId: "agent-a", scope: "mission", learnings: [], issuedAt: NOW }
    const r = await h.tool("import_mission", { envelope, fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("import_mission: rejects a missing/malformed envelope", async () => {
    const missions = makeMissionStore()
    start(ownerStore(), undefined, missions)
    const missing = await h.tool("import_mission", { fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("invalid")
    const malformed = await h.tool("import_mission", { envelope: "{bad json", fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(malformed.isError).toBe(true)
    expect((malformed.payload as { status: string }).status).toBe("invalid")
  })

  it("import_mission: imports an envelope into an existing mission (string-encoded)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions)
    const envelope = JSON.stringify({
      subject: { missionKey: "PROJ-1234", title: "Ship it" },
      fromAgentId: "agent-a",
      scope: "mission",
      learnings: [{ key: "gotcha", value: "from-a" }],
      issuedAt: NOW,
    })
    const r = await h.tool("import_mission", { envelope, fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; status: string; record: MissionRecord }
    expect(payload.status).toBe("imported")
    expect(payload.record.importedLearnings?.[senderFor("agent-a").did].gotcha.value).toBe("from-a")
  })

  it("import_mission: surfaces an untrusted_source refusal as isError", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions)
    const envelope = { subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-a", scope: "mission", learnings: [], issuedAt: NOW }
    const r = await h.tool("import_mission", { envelope, fromAgentId: "agent-a", trustOfSource: "stranger" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("untrusted_source")
  })

  // ── send_result (gap-2: prepareMissionResult) ──

  it("send_result: reports unsupported when no mission store is wired", async () => {
    start(ownerStore(), makeGrantStore()) // grants but no missions
    const r = await h.tool("send_result", { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1", result: JSON.stringify({ summary: "done" }) })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string; message: string }).status).toBe("unsupported")
    expect((r.payload as { message: string }).message).toContain("no mission store")
  })

  it("send_result: reports missing grant store accurately when only grants is absent (#224)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions) // missions but no grants
    const r = await h.tool("send_result", { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1", result: JSON.stringify({ summary: "done" }) })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string; message: string }).status).toBe("unsupported")
    expect((r.payload as { message: string }).message).toContain("no grant store")
  })

  it("send_result: no_consent for an unknown (stranger) recipient", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), makeGrantStore(), missions)
    const r = await h.tool("send_result", { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1", result: JSON.stringify({ summary: "done" }) })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_consent")
  })

  it("send_result: produces a result envelope attributed to self (from whoami), named by missionKey", async () => {
    const missions = makeMissionStore([missionOf()])
    // owner is family → whoami self; a friend recipient record for agent-a so coordinate consents at the identity tier.
    const store = makeStore([
      ownerRecord(),
      { ...ownerRecord(), id: "rec-a", name: "Delegator", role: "agent-peer", kind: "agent", trustLevel: "friend", externalIds: [{ provider: "a2a-agent", externalId: "agent-a", linkedAt: NOW }] },
    ])
    start(store, makeGrantStore(), missions)
    const r = await h.tool("send_result", { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1", result: JSON.stringify({ summary: "Auth audited", outputs: { findings: "2" } }) })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; envelope: { subject: { missionKey: string }; fromAgentId: string; requestId: string; result: { summary: string } } }
    expect(payload.ok).toBe(true)
    expect(payload.envelope.subject.missionKey).toBe("PROJ-1234")
    expect(payload.envelope.fromAgentId).toBe("owner-1") // self from whoami
    expect(payload.envelope.requestId).toBe("req-1")
    expect(payload.envelope.result.summary).toBe("Auth audited")
  })

  it("send_result: not_found when the missionId does not resolve", async () => {
    const missions = makeMissionStore() // empty
    start(ownerStore(), makeGrantStore(), missions)
    const r = await h.tool("send_result", { missionId: "ghost", toAgentId: "agent-a", requestId: "req-1", result: JSON.stringify({ summary: "x" }) })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("not_found")
  })

  it("send_result: refuses with no_self when whoami resolves no self instead of emitting empty fromAgentId (#224)", async () => {
    const missions = makeMissionStore([missionOf()])
    const store = makeStore([
      { ...ownerRecord(), id: "rec-a", name: "Delegator", role: "agent-peer", kind: "agent", trustLevel: "friend", externalIds: [{ provider: "a2a-agent", externalId: "agent-a", linkedAt: NOW }] },
    ])
    start(store, makeGrantStore(), missions)
    const r = await h.tool("send_result", { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1", result: JSON.stringify({ summary: "done" }) })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_self")
    expect((await missions.get("m-1"))?.results).toBeUndefined()
  })

  it("send_result: rejects missing/blank requestId or missing/malformed result instead of recording results[''] (#224)", async () => {
    const missions = makeMissionStore([missionOf()])
    const store = makeStore([
      ownerRecord(),
      { ...ownerRecord(), id: "rec-a", name: "Delegator", role: "agent-peer", kind: "agent", trustLevel: "friend", externalIds: [{ provider: "a2a-agent", externalId: "agent-a", linkedAt: NOW }] },
    ])
    start(store, makeGrantStore(), missions)
    for (const args of [
      { missionId: "m-1", toAgentId: "agent-a" },
      { missionId: "m-1", toAgentId: "agent-a", requestId: "", result: JSON.stringify({ summary: "done" }) },
      { missionId: "m-1", toAgentId: "agent-a", requestId: "__proto__", result: JSON.stringify({ summary: "done" }) },
      { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1" },
      { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1", result: "{bad json" },
      { missionId: "m-1", toAgentId: "agent-a", requestId: "req-1", result: JSON.stringify({ summary: "   " }) },
    ]) {
      const r = await h.tool("send_result", args)
      expect(r.isError, JSON.stringify(args)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(args)).toBe("invalid")
    }
    expect((await missions.get("m-1"))?.results).toBeUndefined()
  })

  // ── import_result (gap-2: importMissionResult) ──

  it("import_result: reports unsupported with no mission store", async () => {
    start(ownerStore())
    const envelope = { subject: { missionKey: "PROJ-1234", title: "T" }, fromAgentId: "agent-b", requestId: "req-1", result: { requestId: "req-1", summary: "done" }, issuedAt: NOW }
    const r = await h.tool("import_result", { envelope, fromAgentId: "agent-b", trustOfSource: "friend" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("import_result: rejects a missing/malformed envelope", async () => {
    const missions = makeMissionStore()
    start(ownerStore(), undefined, missions)
    const missing = await h.tool("import_result", { fromAgentId: "agent-b", trustOfSource: "friend" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("invalid")
    const malformed = await h.tool("import_result", { envelope: "{bad json", fromAgentId: "agent-b", trustOfSource: "friend" })
    expect(malformed.isError).toBe(true)
    expect((malformed.payload as { status: string }).status).toBe("invalid")
  })

  it("import_result: lands B's deliverable on A's mission (correlated to a first-party delegation whose assignee is B)", async () => {
    const missionWithDelegation = missionOf({ delegations: { "req-1": { task: { requestId: "req-1", summary: "Audit auth" }, assignee: { agentId: senderFor("agent-b").did }, provenance: { origin: "first_party" } } } })
    const missions = makeMissionStore([missionWithDelegation])
    start(ownerStore(), undefined, missions)
    const envelope = JSON.stringify({ subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-b", requestId: "req-1", result: { requestId: "req-1", summary: "Auth audited - 2 findings" }, issuedAt: NOW })
    const r = await h.tool("import_result", { envelope, fromAgentId: "agent-b", trustOfSource: "friend" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; status: string; record: MissionRecord }
    expect(payload.ok).toBe(true)
    expect(payload.status).toBe("imported")
    expect(payload.record.importedResults![senderFor("agent-b").did]["req-1"].summary).toBe("Auth audited - 2 findings")
  })

  it("import_result: a second, different result for the same request answers noop and keeps the first (#224)", async () => {
    const missionWithDelegation = missionOf({ delegations: { "req-1": { task: { requestId: "req-1", summary: "Audit auth" }, assignee: { agentId: senderFor("agent-b").did }, provenance: { origin: "first_party" } } } })
    const missions = makeMissionStore([missionWithDelegation])
    start(ownerStore(), undefined, missions)
    const envelopeOf = (summary: string) => ({ subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-b", requestId: "req-1", result: { requestId: "req-1", summary }, issuedAt: NOW })
    const first = await h.tool("import_result", { envelope: envelopeOf("first"), fromAgentId: "agent-b", trustOfSource: "friend" })
    expect((first.payload as { status: string }).status).toBe("imported")
    const second = await h.tool("import_result", { envelope: envelopeOf("second"), fromAgentId: "agent-b", trustOfSource: "friend" })
    expect(second.isError).toBe(false)
    expect(second.payload).toMatchObject({ ok: true, status: "noop" })
    expect((await missions.get("m-1"))?.importedResults?.[senderFor("agent-b").did]?.["req-1"]?.summary).toBe("first")
  })

  it("import_result: an envelope it can't correlate or read is invalid and lands nothing (#224)", async () => {
    const missionWithDelegation = missionOf({ delegations: { "req-1": { task: { requestId: "req-1", summary: "Audit auth" }, assignee: { agentId: senderFor("agent-b").did }, provenance: { origin: "first_party" } } } })
    const missions = makeMissionStore([missionWithDelegation])
    start(ownerStore(), undefined, missions)
    const good = { subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-b", requestId: "req-1", result: { requestId: "req-1", summary: "x" }, issuedAt: NOW }
    for (const envelope of [
      { ...good, result: { requestId: "req-other", summary: "x" } },
      { ...good, subject: undefined },
      { ...good, subject: { title: "no key" } },
      { ...good, requestId: "" },
      { ...good, result: undefined },
      { ...good, result: { requestId: "req-1" } },
    ]) {
      const r = await h.tool("import_result", { envelope, fromAgentId: "agent-b", trustOfSource: "friend" })
      expect(r.isError, JSON.stringify(envelope)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(envelope)).toBe("invalid")
    }
    expect((await missions.get("m-1"))?.importedResults).toBeUndefined()
  })

  it("import_mission and import_coordination: learnings, outcomes, an intent or a task they can't read are invalid (#224 review)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions)
    const subject = { missionKey: "PROJ-1234", title: "T" }
    for (const extra of [{ learnings: [null] }, { learnings: { length: 1 } }, { learnings: [{ key: "__proto__", value: "v" }] }, { outcomes: [null] }, { outcomes: "x" }]) {
      const r = await h.tool("import_mission", { envelope: { subject, fromAgentId: "agent-b", issuedAt: NOW, ...extra }, fromAgentId: "agent-b", trustOfSource: "friend" })
      expect((r.payload as { status: string }).status, JSON.stringify(extra)).toBe("invalid")
    }
    for (const extra of [{ intent: "request", task: null }, { intent: "request", task: { summary: "no id" } }, { intent: "seize" }]) {
      const r = await h.tool("import_coordination", { envelope: { subject, fromAgentId: "agent-b", issuedAt: NOW, ...extra }, fromAgentId: "agent-b", trustOfSource: "friend" })
      expect((r.payload as { status: string }).status, JSON.stringify(extra)).toBe("invalid")
    }
  })

  it("import_result: a requestId named like an Object property is no delegation (#224 review)", async () => {
    const missions = makeMissionStore([missionOf({ delegations: {} })])
    start(ownerStore(), undefined, missions)
    for (const requestId of ["constructor", "toString"]) {
      const envelope = { subject: { missionKey: "PROJ-1234", title: "T" }, fromAgentId: "agent-b", requestId, result: { requestId, summary: "x" }, issuedAt: NOW }
      const r = await h.tool("import_result", { envelope, fromAgentId: "agent-b", trustOfSource: "friend" })
      expect((r.payload as { status: string }).status, requestId).toBe("no_delegation")
    }
  })

  it("import_mission and import_coordination: an envelope with no mission subject is invalid (#224)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerStore(), undefined, missions)
    for (const tool of ["import_mission", "import_coordination"]) {
      for (const subject of [undefined, null, {}, { missionKey: 7 }]) {
        const r = await h.tool(tool, { envelope: { subject, fromAgentId: "agent-b", issuedAt: NOW }, fromAgentId: "agent-b", trustOfSource: "friend" })
        expect(r.isError, `${tool} ${JSON.stringify(subject)}`).toBe(true)
        expect((r.payload as { status: string }).status, `${tool} ${JSON.stringify(subject)}`).toBe("invalid")
      }
    }
  })

  it("import_result: assignee_mismatch when a trusted NON-assignee submits a result for a real requestId (finding 1, isError true)", async () => {
    // A delegated req-1 to agent-b; a different trusted peer agent-c tries to inject a result.
    const missionWithDelegation = missionOf({ delegations: { "req-1": { task: { requestId: "req-1", summary: "Audit auth" }, assignee: { agentId: senderFor("agent-b").did }, provenance: { origin: "first_party" } } } })
    const missions = makeMissionStore([missionWithDelegation])
    start(ownerStore(), undefined, missions)
    const envelope = JSON.stringify({ subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-c", requestId: "req-1", result: { requestId: "req-1", summary: "forged" }, issuedAt: NOW })
    const r = await h.tool("import_result", { envelope, fromAgentId: "agent-c", trustOfSource: "family" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("assignee_mismatch")
  })

  it("import_result: no_delegation when the result correlates to no prior delegation (isError true)", async () => {
    const missions = makeMissionStore([missionOf()]) // no delegations
    start(ownerStore(), undefined, missions)
    const envelope = JSON.stringify({ subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-b", requestId: "req-1", result: { requestId: "req-1", summary: "x" }, issuedAt: NOW })
    const r = await h.tool("import_result", { envelope, fromAgentId: "agent-b", trustOfSource: "friend" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_delegation")
  })

  it("import_result: untrusted_source for a stranger source (isError true)", async () => {
    const missions = makeMissionStore([missionOf({ delegations: { "req-1": { task: { requestId: "req-1", summary: "t" }, provenance: { origin: "first_party" } } } })])
    start(ownerStore(), undefined, missions)
    const envelope = { subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-b", requestId: "req-1", result: { requestId: "req-1", summary: "x" }, issuedAt: NOW }
    const r = await h.tool("import_result", { envelope, fromAgentId: "agent-b", trustOfSource: "stranger" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("untrusted_source")
  })
})

describe("coordination tools/call dispatch (brick 5)", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  function start(store: FriendStore, grants?: GrantStore, missions?: MissionStore) {
    const server = createFriendsMcpServer({ store, grants, missions, stdin: h.stdin, stdout: h.stdout })
    server.start()
    return server
  }

  /** Owner (so whoami resolves self) + a FRIEND a2a-peer for `agent-b` (so the
   * identity-tier "coordinate" scope consents under the tiered default). */
  function ownerAndFriendPeer(): FriendStore {
    return makeStore([
      ownerRecord(),
      {
        ...ownerRecord(),
        id: "rec-b",
        name: "Peer B",
        role: "agent-peer",
        kind: "agent",
        trustLevel: "friend",
        externalIds: [{ provider: "a2a-agent", externalId: "agent-b", linkedAt: NOW }],
      },
    ])
  }

  // ── coordinate (producer) ──

  it("coordinate: reports unsupported when no mission store is wired", async () => {
    start(ownerAndFriendPeer(), makeGrantStore()) // grants but no missions
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "request" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string; message: string }).status).toBe("unsupported")
    expect((r.payload as { message: string }).message).toContain("no mission store")
  })

  it("coordinate: reports missing grant store accurately when only grants is absent (#224)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), undefined, missions) // missions but no grants
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "request" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string; message: string }).status).toBe("unsupported")
    expect((r.payload as { message: string }).message).toContain("no grant store")
  })

  it("coordinate: rejects an unrecognized intent", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), makeGrantStore(), missions)
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "cancel" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("invalid")
  })

  it("coordinate: no_consent for an unknown (stranger) recipient", async () => {
    const missions = makeMissionStore([missionOf()])
    // owner resolves self; recipient agent-z is unknown → stranger → no_consent.
    start(ownerAndFriendPeer(), makeGrantStore(), missions)
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-z", intent: "request" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_consent")
  })

  it("coordinate: produces a request envelope for a friend peer (self from whoami)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), makeGrantStore(), missions)
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "request", note: "take the API side?" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; envelope: { intent: string; subject: { missionKey: string }; fromAgentId: string; note: string } }
    expect(payload.ok).toBe(true)
    expect(payload.envelope.intent).toBe("request")
    expect(payload.envelope.subject.missionKey).toBe("PROJ-1234")
    expect(payload.envelope.fromAgentId).toBe("owner-1")
    expect(payload.envelope.note).toBe("take the API side?")
  })

  it("coordinate: threads a string-encoded task-spec onto a request (gap-1) — mints a requestId, records the delegation", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), makeGrantStore(), missions)
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "request", task: JSON.stringify({ summary: "Audit auth", details: "token path" }) })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; envelope: { task?: { requestId: string; summary: string; details?: string } } }
    expect(payload.ok).toBe(true)
    expect(payload.envelope.task).toBeDefined()
    expect(typeof payload.envelope.task!.requestId).toBe("string")
    expect(payload.envelope.task!.requestId.length).toBeGreaterThan(0)
    expect(payload.envelope.task!.summary).toBe("Audit auth")
    expect(payload.envelope.task!.details).toBe("token path")
    // the delegation is recorded first-party on the producer's mission
    const stored = await (missions.get("m-1"))
    expect(stored!.delegations![payload.envelope.task!.requestId].task.summary).toBe("Audit auth")
  })

  it("coordinate: a task on a non-request intent is ignored (no task on the offer envelope)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), makeGrantStore(), missions)
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "offer", task: JSON.stringify({ summary: "ignored" }) })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; envelope: Record<string, unknown> }
    expect(payload.ok).toBe(true)
    expect("task" in payload.envelope).toBe(false)
  })

  it("coordinate: refuses with no_self when whoami resolves no self instead of emitting empty fromAgentId (#224)", async () => {
    const missions = makeMissionStore([missionOf()])
    const store = makeStore([
      {
        ...ownerRecord(),
        id: "rec-b",
        name: "Peer B",
        role: "agent-peer",
        kind: "agent",
        trustLevel: "friend",
        externalIds: [{ provider: "a2a-agent", externalId: "agent-b", linkedAt: NOW }], // not a local owner
      },
    ])
    start(store, makeGrantStore(), missions)
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "request" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("no_self")
    expect((await missions.get("m-1"))?.coordination).toBeUndefined()
  })

  it("coordinate: a handoff without valid proposedAssignee is invalid, and a valid handoff logs proposedAssignee (#224)", async () => {
    const missions = makeMissionStore([
      missionOf({ coordination: { assignee: { agentId: "owner-1" }, assignedAt: NOW, log: [] } }),
    ])
    start(ownerAndFriendPeer(), makeGrantStore(), missions)

    for (const proposedAssignee of [undefined, "{bad json", JSON.stringify({}), JSON.stringify({ agentId: "" })]) {
      const bad = await h.tool("coordinate", {
        missionId: "m-1",
        toAgentId: "agent-b",
        intent: "handoff",
        ...(proposedAssignee !== undefined ? { proposedAssignee } : {}),
      })
      expect(bad.isError, String(proposedAssignee)).toBe(true)
      expect((bad.payload as { status: string }).status, String(proposedAssignee)).toBe("invalid")
    }

    const ok = await h.tool("coordinate", {
      missionId: "m-1",
      toAgentId: "agent-b",
      intent: "handoff",
      proposedAssignee: JSON.stringify({ agentId: "agent-b" }),
    })
    expect(ok.isError).toBe(false)
    expect((await missions.get("m-1"))?.coordination?.log[0]?.proposedAssignee).toEqual({ agentId: "agent-b" })
  })

  it("coordinate: a handoff by a non-assignee surfaces not_assignee (the one precondition)", async () => {
    const missions = makeMissionStore([missionOf()]) // no assignee
    start(ownerAndFriendPeer(), makeGrantStore(), missions)
    const r = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "handoff", proposedAssignee: JSON.stringify({ agentId: "agent-b" }) })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("not_assignee")
  })

  it("coordinate: an accept claims the assignment (assignee=self) — readable via get_coordination", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), makeGrantStore(), missions)
    const acc = await h.tool("coordinate", { missionId: "m-1", toAgentId: "agent-b", intent: "accept" })
    expect(acc.isError).toBe(false)
    const read = await h.tool("get_coordination", { missionId: "m-1" })
    expect((read.payload as { assignee: { agentId: string } }).assignee.agentId).toBe("owner-1")
  })

  // ── import_coordination (consumer) ──

  it("import_coordination: reports unsupported with no mission store", async () => {
    start(ownerAndFriendPeer())
    const envelope = { subject: { missionKey: "PROJ-1234", title: "T" }, fromAgentId: "agent-a", intent: "request", issuedAt: NOW }
    const r = await h.tool("import_coordination", { envelope, fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("import_coordination: rejects a missing/malformed envelope", async () => {
    const missions = makeMissionStore()
    start(ownerAndFriendPeer(), undefined, missions)
    const missing = await h.tool("import_coordination", { fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(missing.isError).toBe(true)
    expect((missing.payload as { status: string }).status).toBe("invalid")
    const malformed = await h.tool("import_coordination", { envelope: "{bad json", fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(malformed.isError).toBe(true)
    expect((malformed.payload as { status: string }).status).toBe("invalid")
  })

  it("import_coordination: an accept assigns the sender (status assigned, string-encoded)", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), undefined, missions)
    const envelope = JSON.stringify({
      subject: { missionKey: "PROJ-1234", title: "Ship it" },
      fromAgentId: "agent-a",
      intent: "accept",
      issuedAt: NOW,
    })
    const r = await h.tool("import_coordination", { envelope, fromAgentId: "agent-a", trustOfSource: "friend" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { ok: boolean; status: string; record: MissionRecord }
    expect(payload.status).toBe("assigned")
    expect(payload.record.coordination?.assignee?.agentId).toBe(senderFor("agent-a").did)
  })

  it("import_coordination: rejects malformed/future issuedAt ('9999') and handoff without proposedAssignee, and logs proposedAssignee on valid handoff (#224)", async () => {
    const missions = makeMissionStore([
      missionOf({ coordination: { assignee: { agentId: "owner-1" }, assignedAt: NOW, log: [] } }),
    ])
    start(ownerAndFriendPeer(), undefined, missions)

    for (const extra of [
      { intent: "accept", issuedAt: "9999" },
      { intent: "accept", issuedAt: "9999-12-31T23:59:59.999Z" },
      { intent: "accept", issuedAt: "not-a-date" },
      { intent: "handoff", issuedAt: NOW },
      { intent: "handoff", issuedAt: NOW, proposedAssignee: { agentId: "" } },
    ]) {
      const r = await h.tool("import_coordination", {
        envelope: { subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-a", ...extra },
        fromAgentId: "agent-a",
        trustOfSource: "acquaintance",
      })
      expect(r.isError, JSON.stringify(extra)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(extra)).toBe("invalid")
    }
    expect((await missions.get("m-1"))?.coordination?.assignee).toEqual({ agentId: "owner-1" })

    const validHandoff = await h.tool("import_coordination", {
      envelope: {
        subject: { missionKey: "PROJ-1234", title: "Ship it" },
        fromAgentId: "agent-a",
        intent: "handoff",
        proposedAssignee: { agentId: "agent-c" },
        issuedAt: NOW,
      },
      fromAgentId: "agent-a",
      trustOfSource: "friend",
    })
    expect(validHandoff.isError).toBe(false)
    expect((await missions.get("m-1"))?.coordination?.log[0]?.proposedAssignee).toEqual({ agentId: "agent-c" })
  })

  it("import_coordination: surfaces an untrusted_source refusal as isError", async () => {
    const missions = makeMissionStore([missionOf()])
    start(ownerAndFriendPeer(), undefined, missions)
    const envelope = { subject: { missionKey: "PROJ-1234", title: "Ship it" }, fromAgentId: "agent-a", intent: "request", issuedAt: NOW }
    const r = await h.tool("import_coordination", { envelope, fromAgentId: "agent-a", trustOfSource: "stranger" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("untrusted_source")
  })

  // ── get_coordination (read lens) ──

  it("get_coordination: reports unsupported with no mission store", async () => {
    start(ownerAndFriendPeer())
    const r = await h.tool("get_coordination", { missionId: "m-1" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("unsupported")
  })

  it("get_coordination: returns the empty default for a mission that was never coordinated", async () => {
    const missions = makeMissionStore([missionOf()]) // no coordination sub-object
    start(ownerAndFriendPeer(), undefined, missions)
    const r = await h.tool("get_coordination", { missionId: "m-1" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { assignee: undefined; log: unknown[] }
    expect(payload.assignee).toBeUndefined()
    expect(payload.log).toEqual([])
  })

  it("get_coordination: returns the populated coordination sub-object when present", async () => {
    const missions = makeMissionStore([
      missionOf({ coordination: { assignee: { agentId: "agent-b" }, assignedAt: NOW, log: [{ intent: "accept", fromAgentId: "agent-b", at: NOW }] } }),
    ])
    start(ownerAndFriendPeer(), undefined, missions)
    const r = await h.tool("get_coordination", { missionId: "m-1" })
    expect(r.isError).toBe(false)
    const payload = r.payload as { assignee: { agentId: string }; log: unknown[] }
    expect(payload.assignee.agentId).toBe("agent-b")
    expect(payload.log).toHaveLength(1)
  })

  it("get_coordination: not-found surfaces as isError", async () => {
    const missions = makeMissionStore()
    start(ownerAndFriendPeer(), undefined, missions)
    const r = await h.tool("get_coordination", { missionId: "ghost" })
    expect(r.isError).toBe(true)
    expect((r.payload as { status: string }).status).toBe("not_found")
  })
})

describe("set_preference, set_access, github provider, and mixed-room upsert_group dispatch", () => {
  let h: Harness
  beforeEach(() => {
    h = new Harness()
  })
  afterEach(() => {
    h.stdin.destroy()
    h.stdout.destroy()
  })

  it("set_preference: sets, enforces precedence, overrides, removes, handles noop, and rejects invalid input", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()

    // Empty args refuses and names required fields verbatim.
    const empty = await h.tool("set_preference", {})
    expect(empty.isError).toBe(true)
    expect((empty.payload as { message: string }).message).toContain("friendId")
    expect((empty.payload as { message: string }).message).toContain("key")

    // Invalid boolean arguments are rejected.
    const badBool = await h.tool("set_preference", { friendId: owner.id, key: "k", remove: "maybe" })
    expect(badBool.isError).toBe(true)
    expect((badBool.payload as { status: string }).status).toBe("invalid")

    const badOverride = await h.tool("set_preference", { friendId: owner.id, key: "k", value: "x", provenance: "stated", source: "s", override: 1 })
    expect(badOverride.isError).toBe(true)

    // Set a stated preference with expiry.
    const saved = await h.tool("set_preference", {
      friendId: owner.id,
      key: "verbosity",
      value: "concise",
      provenance: "stated",
      source: "owner:stdio",
      expiresAt: "2028-01-01T00:00:00Z",
    })
    expect(saved.isError).toBe(false)
    expect((saved.payload as { record: FriendRecord }).record.relationshipPolicy?.preferences.verbosity).toEqual({
      value: "concise",
      provenance: "stated",
      version: 1,
      source: "owner:stdio",
      expiresAt: "2028-01-01T00:00:00.000Z",
    })

    // Observed cannot overwrite active stated unless override is true (accepts string "false"/"true" too).
    const blocked = await h.tool("set_preference", {
      friendId: owner.id,
      key: "verbosity",
      value: "detailed",
      provenance: "observed",
      source: "session:2",
      override: "false",
    })
    expect(blocked.isError).toBe(true)
    expect((blocked.payload as { status: string }).status).toBe("override_required")

    const overridden = await h.tool("set_preference", {
      friendId: owner.id,
      key: "verbosity",
      value: 2,
      provenance: "observed",
      source: "session:2",
      override: "true",
    })
    expect(overridden.isError).toBe(false)
    expect((overridden.payload as { record: FriendRecord }).record.relationshipPolicy?.preferences.verbosity.value).toBe(2)

    // Contradictory remove + value or remove + expiresAt is rejected.
    const badRemoveVal = await h.tool("set_preference", { friendId: owner.id, key: "verbosity", remove: true, value: "x" })
    expect(badRemoveVal.isError).toBe(true)
    expect((badRemoveVal.payload as { status: string }).status).toBe("invalid")

    const badRemoveExp = await h.tool("set_preference", { friendId: owner.id, key: "verbosity", remove: true, expiresAt: "2028-01-01" })
    expect(badRemoveExp.isError).toBe(true)
    expect((badRemoveExp.payload as { status: string }).status).toBe("invalid")

    // Remove succeeds, then removing again returns noop.
    const removed = await h.tool("set_preference", { friendId: owner.id, key: "verbosity", remove: true })
    expect(removed.isError).toBe(false)
    expect((removed.payload as { status: string }).status).toBe("updated")

    const noop = await h.tool("set_preference", { friendId: owner.id, key: "verbosity", remove: true })
    expect(noop.isError).toBe(false)
    expect((noop.payload as { status: string }).status).toBe("noop")

    // Remove on missing friend returns isError true.
    const missingRemove = await h.tool("set_preference", { friendId: "ghost", key: "verbosity", remove: true })
    expect(missingRemove.isError).toBe(true)
    expect((missingRemove.payload as { status: string }).status).toBe("not_found")

    server.stop()
  })

  it("set_access: updates access fields locally with audit, blocks non-local transports, and enforces trustReset", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    const audit = new MemoryAuditSink()
    const server = createFriendsMcpServer({ store, audit, stdin: h.stdin, stdout: h.stdout })
    server.start()

    // Empty args refuses and names friendId verbatim.
    const empty = await h.tool("set_access", {})
    expect(empty.isError).toBe(true)
    expect((empty.payload as { message: string }).message).toContain("friendId")

    // Local session commits and audits action:"set_access".
    const ok = await h.tool("set_access", {
      friendId: owner.id,
      admissionState: "active",
      initiativePolicy: "proactive",
      capabilityProfileId: "operator-full",
    })
    expect(ok.isError).toBe(false)
    expect((ok.payload as { record: FriendRecord }).record).toMatchObject({
      admissionState: "active",
      initiativePolicy: "proactive",
      capabilityProfileId: "operator-full",
      trustLevel: "family",
    })
    expect(audit.list()).toHaveLength(1)
    expect(audit.list()[0]).toMatchObject({
      action: "set_access",
      targetId: owner.id,
      level: "family",
      admissionState: "active",
      initiativePolicy: "proactive",
      capabilityProfileId: "operator-full",
      actor: "agent:stdio",
      originSense: "stdio",
    })

    // Clear capabilityProfileId with null.
    const cleared = await h.tool("set_access", { friendId: owner.id, capabilityProfileId: null })
    expect(cleared.isError).toBe(false)
    expect((cleared.payload as { record: FriendRecord }).record.capabilityProfileId).toBeUndefined()

    // Zero-field call is rejected without auditing.
    const zero = await h.tool("set_access", { friendId: owner.id })
    expect(zero.isError).toBe(true)
    expect((zero.payload as { status: string }).status).toBe("invalid")
    expect(audit.list()).toHaveLength(2)
    server.stop()

    // Non-local transport downgrades without writing or auditing.
    const hRemote = new Harness()
    const remoteServer = createFriendsMcpServer({
      store,
      audit,
      controlContext: { actor: "remote:user", originSense: "open-sense", senseType: "open" },
      stdin: hRemote.stdin,
      stdout: hRemote.stdout,
    })
    remoteServer.start()
    const downgraded = await hRemote.tool("set_access", { friendId: owner.id, admissionState: "revoked" })
    expect(downgraded.isError).toBe(true)
    expect((downgraded.payload as { status: string }).status).toBe("downgraded")
    expect((await store.get(owner.id))?.admissionState).toBe("active")
    expect(audit.list()).toHaveLength(2)
    remoteServer.stop()
    hRemote.stdin.destroy()
    hRemote.stdout.destroy()

    // Without audit sink wired, set_access still succeeds.
    const hNoAudit = new Harness()
    const noAuditServer = createFriendsMcpServer({ store, stdin: hNoAudit.stdin, stdout: hNoAudit.stdout })
    noAuditServer.start()
    const unaudited = await hNoAudit.tool("set_access", { friendId: owner.id, initiativePolicy: "reactive_only" })
    expect(unaudited.isError).toBe(false)
    expect((await store.get(owner.id))?.initiativePolicy).toBe("reactive_only")
    noAuditServer.stop()
    hNoAudit.stdin.destroy()
    hNoAudit.stdout.destroy()
  })

  it("link_identity accepts github and upsert_group validates participants up front and supports mixed rooms", async () => {
    const store = makeStore()
    const owner = seedOwner(store)
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()

    const linked = await h.tool("link_identity", { friendId: owner.id, provider: "github", externalId: "octocat" })
    expect(linked.isError).toBe(false)
    expect((linked.payload as { record: FriendRecord }).record.externalIds.some((e) => e.provider === "github" && e.externalId === "octocat")).toBe(true)

    // Invalid groupExternalId or participants rejected up front with zero writes.
    for (const bad of [
      {},
      { groupExternalId: "   ", participants: [] },
      { groupExternalId: "room-1", participants: "{not json" },
      { groupExternalId: "room-1", participants: [{ provider: "aad" }] },
      { groupExternalId: "room-1", participants: [{ provider: "slack", externalId: "u1" }] },
      { groupExternalId: "room-1", participants: [{ provider: "github", externalId: "  " }] },
      { groupExternalId: "room-1", participants: [{ provider: "github", externalId: "u1", displayName: 42 }] },
      { groupExternalId: "room-1", participants: [{ provider: "github", externalId: "u1", kind: "bot" }] },
    ]) {
      const r = await h.tool("upsert_group", bad)
      expect(r.isError, JSON.stringify(bad)).toBe(true)
      expect((r.payload as { status: string }).status, JSON.stringify(bad)).toBe("invalid")
    }

    // Mixed room: human gets acquaintance, a2a-agent stays stranger with agent shape.
    const mixed = await h.tool("upsert_group", {
      groupExternalId: "room-mixed",
      participants: [
        { provider: "github", externalId: "alice", displayName: "Alice" },
        { provider: "a2a-agent", externalId: "peer-1", displayName: "Peer One" },
      ],
    })
    expect(mixed.isError).toBe(false)
    expect((mixed.payload as Array<{ name: string; trustLevel: string }>).map((x) => [x.name, x.trustLevel])).toEqual([
      ["Alice", "acquaintance"],
      ["Peer One", "stranger"],
    ])

    server.stop()
  })

  it("resolve_speaker and evaluate_meeting_transition: validate inputs and evaluate live meeting transitions", async () => {
    const store = makeStore([
      {
        ...ownerRecord(),
        id: "ari-1",
        name: "Ari",
        trustLevel: "family",
        admissionState: "active",
        externalIds: [
          { provider: "aad", externalId: "entra-ari", tenantId: "t-1", linkedAt: NOW },
          { provider: "aad", externalId: "group:standup", linkedAt: NOW },
        ],
      },
      {
        ...ownerRecord(),
        id: "sam-1",
        name: "Sam",
        trustLevel: "friend",
        admissionState: "active",
        externalIds: [
          { provider: "aad", externalId: "entra-sam", tenantId: "t-1", linkedAt: NOW },
          { provider: "aad", externalId: "group:standup", linkedAt: NOW },
        ],
        relationshipPolicy: {
          schemaVersion: 1,
          version: 1,
          preferences: { tone: { value: "direct", provenance: "stated", version: 1, source: "teams" } },
        },
      },
    ])
    const server = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    server.start()

    // Invalid optional args rejected on resolve_speaker
    for (const bad of [
      { provider: "aad", externalId: "entra-sam", authenticated: "maybe" },
      { provider: "aad", externalId: "entra-sam", roomCeiling: "boss" },
      { provider: "aad", externalId: "entra-sam", channel: "not-a-channel" },
      { provider: "aad", externalId: "entra-sam", identitySource: "biometric" },
      { provider: "aad", externalId: "entra-sam", participantType: "vip" },
    ]) {
      const r = await h.tool("resolve_speaker", bad)
      expect(r.isError, JSON.stringify(bad)).toBe(true)
      expect((r.payload as { status: string }).status).toBe("invalid")
    }

    // Valid resolve_speaker returns style + effective trust
    const resolved = await h.tool("resolve_speaker", {
      provider: "aad",
      externalId: "entra-sam",
      tenantId: "t-1",
      homeTenantId: "t-1",
      groupExternalId: "group:standup",
      roomCeiling: "family",
      channel: "voice",
      authenticated: true,
      identitySource: "platform_verified",
      participantType: "internal",
    })
    expect(resolved.isError).toBe(false)
    expect(resolved.payload).toMatchObject({
      resolved: true,
      effectiveTrustLevel: "friend",
      roomTrustCeiling: "friend",
      style: { preferences: { tone: "direct" } },
    })

    // Invalid args rejected on evaluate_meeting_transition
    for (const bad of [
      {},
      { previous_roster: "not-json", current_roster: [] },
      { previous_roster: [], current_roster: [{ provider: 123, externalId: "x" }] },
      { previous_roster: [], current_roster: [{ provider: "aad", externalId: "x", participantType: "bogus" }] },
      { previous_roster: [], current_roster: [{ provider: "aad", externalId: "x", authenticated: "yes" }] },
      { previous_roster: [], current_roster: [{ provider: "aad", externalId: "x", identitySource: "guess" }] },
      { previous_roster: [], current_roster: [{ provider: "aad", externalId: "x", displayName: 7 }] },
      { previous_roster: [], current_roster: [{ provider: "aad", externalId: "x", tenantId: 7 }] },
      { previous_roster: [], current_roster: [], roster_verified: "maybe" },
      { previous_roster: [], current_roster: [], channel: "bogus" },
    ]) {
      const r = await h.tool("evaluate_meeting_transition", bad)
      expect(r.isError, JSON.stringify(bad)).toBe(true)
      expect((r.payload as { status: string }).status).toBe("invalid")
    }

    // Valid evaluate_meeting_transition emits ceiling_dropped + requires_voice_session_reset
    const drop = await h.tool("evaluate_meeting_transition", {
      previous_roster: JSON.stringify([
        { provider: "aad", externalId: "entra-ari", tenantId: "t-1", participantType: "internal", authenticated: true, identitySource: "platform_verified" },
        { provider: "aad", externalId: "entra-sam", tenantId: "t-1", participantType: "internal", authenticated: true },
      ]),
      current_roster: [
        { provider: "aad", externalId: "entra-ari", tenantId: "t-1", participantType: "internal", authenticated: true },
        { provider: "aad", externalId: "entra-sam", tenantId: "t-1", participantType: "internal", authenticated: true },
        { provider: "aad", externalId: "entra-guest", displayName: "Guest", tenantId: "t-ext", participantType: "external_guest", authenticated: true },
      ],
      home_tenant_id: "t-1",
      group_external_id: "group:standup",
      channel: "voice",
      roster_verified: true,
    })
    expect(drop.isError).toBe(false)
    expect(drop.payload).toMatchObject({
      ceiling_before: "friend",
      ceiling_after: "stranger",
      ceiling_dropped: true,
      requires_voice_session_reset: true,
      capability_envelope: { toolTier: "guest_safe", allowInternalTools: false },
    })

    server.stop()
  })

  it("grant_room_scope, revoke_room_scope, evaluate_room_scopes, and transition invalidation over MCP", async () => {
    const makeRoomGrantStore = (): RoomGrantStore => {
      const map = new Map<string, ScopedRoomGrant>()
      return {
        get: async (id) => map.get(id) ?? null,
        put: async (id, grant) => { map.set(id, grant) },
        delete: async (id) => { map.delete(id) },
        listAll: async () => Array.from(map.values()),
      }
    }

    const ari: FriendRecord = {
      ...ownerRecord(),
      id: "owner-ari",
      name: "Ari",
      trustLevel: "family",
      admissionState: "active",
      externalIds: [{ provider: "aad", externalId: "entra-ari", tenantId: "t-1", linkedAt: NOW }],
    }
    const sam: FriendRecord = {
      ...ownerRecord(),
      id: "friend-sam",
      name: "Sam",
      role: "friend",
      trustLevel: "friend",
      admissionState: "active",
      externalIds: [{ provider: "aad", externalId: "entra-sam", tenantId: "t-1", linkedAt: NOW }],
    }
    const store = makeStore([ari, sam])

    // Without roomGrants store wired, all three tools report unsupported cleanly.
    const noStoreServer = createFriendsMcpServer({ store, stdin: h.stdin, stdout: h.stdout })
    noStoreServer.start()
    for (const tool of ["grant_room_scope", "revoke_room_scope", "evaluate_room_scopes"]) {
      const r = await h.tool(tool, {})
      expect(r.isError, tool).toBe(true)
      expect((r.payload as { status: string }).status, tool).toBe("unsupported")
    }
    noStoreServer.stop()

    // With roomGrants + audit wired on local stdio boundary:
    const roomGrants = makeRoomGrantStore()
    const audit = new MemoryAuditSink()
    const hLocal = new Harness()
    const localServer = createFriendsMcpServer({
      store,
      roomGrants,
      audit,
      stdin: hLocal.stdin,
      stdout: hLocal.stdout,
    })
    localServer.start()

    // Invalid inputs on grant_room_scope and evaluate_room_scopes
    for (const bad of [
      {},
      { room_id: "r1", granted_by: ari.id, scopes: "not-json" },
      { room_id: "r1", granted_by: ari.id, scopes: ["q1-pilot"], participants: [{ provider: "bogus", externalId: "x" }] },
      { room_id: "r1", granted_by: ari.id, scopes: ["q1-pilot"], participants: [{ provider: "aad", externalId: "x", tenantId: 7 }] },
      { room_id: "r1", granted_by: ari.id, scopes: ["q1-pilot"], ttl_seconds: "not-a-number" },
    ]) {
      const r = await hLocal.tool("grant_room_scope", bad)
      expect(r.isError, JSON.stringify(bad)).toBe(true)
      expect((r.payload as { status: string }).status).toBe("invalid")
    }
    for (const bad of [
      {},
      { room_id: "   " },
      { room_id: "r1", roster: "not-json" },
      { room_id: "r1", requested_scopes: [123] },
      { room_id: "r1", roster_verified: "maybe" },
      { room_id: "r1", include_inactive: "maybe" },
    ]) {
      const r = await hLocal.tool("evaluate_room_scopes", bad)
      expect(r.isError, JSON.stringify(bad)).toBe(true)
      expect((r.payload as { status: string }).status).toBe("invalid")
    }

    // Non-owner Sam cannot grant; sealed scope rejected even for Ari
    const samDenied = await hLocal.tool("grant_room_scope", {
      room_id: "group:pilot;+;1",
      scopes: ["q1-pilot"],
      granted_by: sam.id,
      participants: [{ provider: "aad", externalId: "entra-jordan", tenantId: "t-partner" }],
    })
    expect(samDenied.isError).toBe(true)
    expect((samDenied.payload as { status: string }).status).toBe("unauthorized")

    const sealedDenied = await hLocal.tool("grant_room_scope", {
      room_id: "group:pilot;+;1",
      scopes: ["private_1on1"],
      granted_by: ari.id,
    })
    expect(sealedDenied.isError).toBe(true)
    expect((sealedDenied.payload as { status: string }).status).toBe("forbidden_scope")

    // Owner Ari grants "q1-pilot" for Jordan with string ttl_seconds
    const granted = await hLocal.tool("grant_room_scope", {
      room_id: "group:pilot;+;1",
      scopes: ["q1-pilot"],
      granted_by: ari.id,
      participants: [{ provider: "aad", externalId: "entra-jordan", tenantId: "t-partner" }],
      ttl_seconds: "3600",
      reason: "Jordan under NDA",
    })
    expect(granted.isError).toBe(false)
    const grantId = (granted.payload as { grant: ScopedRoomGrant }).grant.id
    expect(audit.list()).toHaveLength(1)

    // Evaluate with [Ari, Jordan] -> q1-pilot allowed, internal-roadmap & private_1on1 denied
    const evaluated = await hLocal.tool("evaluate_room_scopes", {
      room_id: "group:pilot;+;1",
      roster: [
        { provider: "aad", externalId: "entra-ari", tenantId: "t-1", participantType: "internal", authenticated: true },
        { provider: "aad", externalId: "entra-jordan", tenantId: "t-partner", participantType: "external_guest", authenticated: true },
      ],
      home_tenant_id: "t-1",
      requested_scopes: ["q1-pilot", "internal-roadmap", "private_1on1"],
    })
    expect(evaluated.isError).toBe(false)
    expect(evaluated.payload).toMatchObject({
      activeScopes: ["q1-pilot"],
      failClosed: false,
      scopeDecisions: {
        "q1-pilot": { allowed: true, reason: "granted" },
        "internal-roadmap": { allowed: false, reason: "scope_not_granted" },
        private_1on1: { allowed: false, reason: "scope_sealed" },
      },
    })

    // evaluate_meeting_transition detects 2nd unapproved external Alex dropping active q1-pilot scope!
    const invalidated = await hLocal.tool("evaluate_meeting_transition", {
      previous_roster: [
        { provider: "aad", externalId: "entra-ari", tenantId: "t-1", participantType: "internal", authenticated: true },
        { provider: "aad", externalId: "entra-jordan", tenantId: "t-partner", participantType: "external_guest", authenticated: true },
      ],
      current_roster: [
        { provider: "aad", externalId: "entra-ari", tenantId: "t-1", participantType: "internal", authenticated: true },
        { provider: "aad", externalId: "entra-jordan", tenantId: "t-partner", participantType: "external_guest", authenticated: true },
        { provider: "aad", externalId: "entra-alex", tenantId: "t-other", participantType: "external_guest", authenticated: true },
      ],
      home_tenant_id: "t-1",
      group_external_id: "group:pilot;+;1",
    })
    expect(invalidated.isError).toBe(false)
    expect(invalidated.payload).toMatchObject({
      active_scopes_before: ["q1-pilot"],
      active_scopes_after: [],
      scopes_dropped: true,
      dropped_scopes: ["q1-pilot"],
      requires_voice_session_reset: true,
      reset_reasons: ["room_scope_invalidated"],
    })

    // Revoke by grant_id succeeds and audits; numeric ttl_seconds without audit sink works too
    const revoked = await hLocal.tool("revoke_room_scope", { grant_id: grantId, revoked_by: ari.id })
    expect(revoked.isError).toBe(false)
    expect(revoked.payload).toMatchObject({ ok: true, status: "revoked", revokedCount: 1 })
    expect(audit.list()).toHaveLength(2)
    localServer.stop()
    hLocal.stdin.destroy()
    hLocal.stdout.destroy()

    // Non-local transport downgrades grant_room_scope and revoke_room_scope
    const hRemote = new Harness()
    const remoteServer = createFriendsMcpServer({
      store,
      roomGrants,
      controlContext: { actor: "remote:user", originSense: "open-sense", senseType: "open" },
      stdin: hRemote.stdin,
      stdout: hRemote.stdout,
    })
    remoteServer.start()
    const dgGrant = await hRemote.tool("grant_room_scope", {
      room_id: "group:pilot;+;1",
      scopes: ["q1-pilot"],
      granted_by: ari.id,
    })
    expect(dgGrant.isError).toBe(true)
    expect((dgGrant.payload as { status: string }).status).toBe("downgraded")

    const dgRevoke = await hRemote.tool("revoke_room_scope", { room_id: "group:pilot;+;1" })
    expect(dgRevoke.isError).toBe(true)
    expect((dgRevoke.payload as { status: string }).status).toBe("downgraded")
    remoteServer.stop()
    hRemote.stdin.destroy()
    hRemote.stdout.destroy()

    // Without audit sink, grant_room_scope (numeric ttl_seconds) and revoke_room_scope still succeed
    const hNoAudit = new Harness()
    const noAuditServer = createFriendsMcpServer({
      store,
      roomGrants,
      stdin: hNoAudit.stdin,
      stdout: hNoAudit.stdout,
    })
    noAuditServer.start()
    const gNum = await hNoAudit.tool("grant_room_scope", {
      room_id: "group:pilot;+;2",
      scopes: ["q1-pilot"],
      granted_by: ari.id,
      ttl_seconds: 120,
    })
    expect(gNum.isError).toBe(false)
    const revRoom = await hNoAudit.tool("revoke_room_scope", { room_id: "group:pilot;+;2" })
    expect(revRoom.isError).toBe(false)
    noAuditServer.stop()
    hNoAudit.stdin.destroy()
    hNoAudit.stdout.destroy()
  })
})
