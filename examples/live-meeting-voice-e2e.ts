// Live voice & Teams meeting readiness — real end-to-end validation harness.
//
// Zero mocks in the loop:
//   1. Spawns the real built `@ouro.bot/friends` MCP server (`dist/mcp/bin.js`)
//      pointed at an isolated on-disk friends directory, speaking JSON-RPC 2.0
//      over stdio.
//   2. Starts a real local RFC 6455 WebSocket realtime-session server (simulating
//      a gpt-realtime / GPT-Live / Gemini Live endpoint with per-connection KV
//      cache and session-scoped tool authorization) and connects with Node 22's
//      real `WebSocket` client.
//   3. Walks a full 4-phase Teams meeting lifecycle and asserts every security
//      invariant with hard failures:
//        Phase 1: Internal-only start (Owner Ari + close teammate Sam) ->
//                 resolve_speaker returns Sam's style + internal voice ceiling
//                 (<300ms); WS session #1 connects with internal tools/context.
//        Phase 2: Unrecognized speaker, voiceprint-only claim, and peer agent ->
//                 all fail closed to `stranger` with zero elevated tools.
//        Phase 3: External guest joins mid-call -> evaluate_meeting_transition
//                 emits ceiling_dropped=true & requires_voice_session_reset=true ->
//                 harness closes WS session #1 (flushing KV cache) and opens
//                 WS session #2 with stripped tools & guest-only context,
//                 proving restricted tool calls and KV carryover are rejected.
//        Phase 4: External guest leaves -> unverified roster delta blocks
//                 re-elevation; fresh verified internal roster restores
//                 internal_team ceiling and opens WS session #3 cleanly.
//
// Run it: npm run example:live-meeting-voice
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { join } from "node:path"
import { performance } from "node:perf_hooks"

import { createFriendsOpenClawPlugin } from "../dist/openclaw/index.js"

const REPO_ROOT = join(__dirname, "..")
const BIN_PATH = join(REPO_ROOT, "dist", "mcp", "bin.js")

if (!existsSync(BIN_PATH)) {
  console.error(`Missing built MCP bin at ${BIN_PATH}. Run \`npm run build\` first.`)
  process.exit(1)
}

// ── 1. Real JSON-RPC-over-stdio MCP client for `dist/mcp/bin.js` ──
interface JsonRpcResponse {
  jsonrpc: string
  id: number | string | null
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

class FriendsMcpClient {
  private readonly child: ChildProcessWithoutNullStreams
  private buf = ""
  private readonly pending = new Map<number, (res: JsonRpcResponse) => void>()
  private nextId = 1

  constructor(dir: string) {
    this.child = spawn("node", [BIN_PATH, "--dir", dir], { stdio: ["pipe", "pipe", "pipe"] })
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf-8")
      this.drain()
    })
    this.child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(`[friends-mcp stderr] ${chunk.toString("utf-8")}`)
    })
  }

  private drain(): void {
    for (;;) {
      const nl = this.buf.indexOf("\n")
      if (nl === -1) return
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (line.length === 0) continue
      const res = JSON.parse(line) as JsonRpcResponse
      const id = typeof res.id === "number" ? res.id : -1
      const resolve = this.pending.get(id)
      if (resolve) {
        this.pending.delete(id)
        resolve(res)
      }
    }
  }

  private request(method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP timeout waiting for ${method} (id=${id})`))
      }, 5000)
      this.pending.set(id, (res) => {
        clearTimeout(timer)
        resolve(res)
      })
      this.child.stdin.write(`${body}\n`)
    })
  }

  async initialize(): Promise<void> {
    const res = await this.request("initialize", {})
    assert.ok(res.result, "MCP initialize must succeed")
  }

  async listTools(): Promise<string[]> {
    const res = await this.request("tools/list", {})
    const tools = (res.result as { tools: Array<{ name: string }> }).tools
    return tools.map((t) => t.name)
  }

  async callTool<T>(name: string, args: Record<string, unknown>): Promise<{ payload: T; isError: boolean; latencyMs: number }> {
    const t0 = performance.now()
    const res = await this.request("tools/call", { name, arguments: args })
    const latencyMs = performance.now() - t0
    const result = res.result as { content: Array<{ type: string; text: string }>; isError: boolean }
    return {
      payload: JSON.parse(result.content[0].text) as T,
      isError: result.isError,
      latencyMs,
    }
  }

  close(): void {
    this.child.kill()
  }
}

// ── 2. Real local RFC 6455 WebSocket realtime-session server (zero deps) ──
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function decodeWsFrames(buffer: Buffer): { frames: Array<{ opcode: number; payload: Buffer }>; remaining: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = []
  let offset = 0

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset]
    const second = buffer[offset + 1]
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let payloadLen = second & 0x7f
    let headerLen = 2

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break
      payloadLen = buffer.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2))
      headerLen = 10
    }

    const maskLen = masked ? 4 : 0
    const frameLen = headerLen + maskLen + payloadLen
    if (offset + frameLen > buffer.length) break

    const payloadStart = offset + headerLen + maskLen
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen))
    if (masked) {
      const maskKey = buffer.subarray(offset + headerLen, offset + headerLen + 4)
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= maskKey[i & 3]
      }
    }

    frames.push({ opcode, payload })
    offset += frameLen
  }

  return { frames, remaining: buffer.subarray(offset) }
}

interface RealtimeSessionState {
  sessionId: string
  trustCeiling: string
  toolTier: string
  allowedTools: Set<string>
  instructions: string
  kvCache: string[]
  closed: boolean
  kvFlushed: boolean
  closeReason?: string
}

class LocalRealtimeVoiceServer {
  private readonly server: Server
  private readonly sockets = new Set<Socket>()
  readonly sessions = new Map<string, RealtimeSessionState>()
  private seq = 0

  constructor() {
    this.server = createServer((_req, res) => {
      res.writeHead(426, { "Content-Type": "text/plain" })
      res.end("Upgrade Required")
    })
    this.server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
      this.handleUpgrade(req, socket)
    })
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket): void {
    const key = req.headers["sec-websocket-key"]
    if (!key) {
      socket.destroy()
      return
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64")
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    )

    this.sockets.add(socket)
    const sessionId = `ws-session-${++this.seq}`
    const state: RealtimeSessionState = {
      sessionId,
      trustCeiling: "stranger",
      toolTier: "guest_safe",
      allowedTools: new Set(["speak_reply"]),
      instructions: "default guest-safe instructions",
      kvCache: [],
      closed: false,
      kvFlushed: false,
    }
    this.sessions.set(sessionId, state)

    const sendJson = (obj: Record<string, unknown>): void => {
      if (!socket.destroyed) {
        socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")))
      }
    }

    sendJson({ type: "session.created", sessionId, kvCacheSize: 0 })

    let rxBuffer = Buffer.alloc(0)
    socket.on("data", (chunk: Buffer) => {
      rxBuffer = Buffer.concat([rxBuffer, chunk])
      const { frames, remaining } = decodeWsFrames(rxBuffer)
      rxBuffer = remaining

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          // Close frame: extract optional close reason and flush KV cache.
          const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString("utf8") : "client_closed"
          state.kvCache.length = 0
          state.kvFlushed = true
          state.closed = true
          state.closeReason = reason
          if (!socket.destroyed) {
            socket.write(encodeWsFrame(0x8, frame.payload.subarray(0, 2)))
            socket.end()
          }
          return
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeWsFrame(0xA, frame.payload))
          continue
        }
        if (frame.opcode !== 0x1) continue

        const msg = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>
        if (msg.type === "session.update") {
          state.trustCeiling = String(msg.trustCeiling ?? "stranger")
          state.toolTier = String(msg.toolTier ?? "guest_safe")
          state.allowedTools = new Set(Array.isArray(msg.tools) ? msg.tools.map(String) : ["speak_reply"])
          state.instructions = String(msg.instructions ?? "")
          sendJson({
            type: "session.updated",
            sessionId,
            trustCeiling: state.trustCeiling,
            toolTier: state.toolTier,
            tools: Array.from(state.allowedTools),
            kvCacheSize: state.kvCache.length,
          })
        } else if (msg.type === "conversation.item.create") {
          const text = String(msg.text ?? "")
          state.kvCache.push(text)
          sendJson({
            type: "conversation.item.created",
            sessionId,
            kvCacheSize: state.kvCache.length,
          })
        } else if (msg.type === "tool.call") {
          const toolName = String(msg.tool ?? "")
          const speakerTrust = String(msg.speakerTrust ?? "stranger")
          const isInternalTool = toolName !== "speak_reply"
          if (!state.allowedTools.has(toolName) || (isInternalTool && speakerTrust === "stranger")) {
            sendJson({
              type: "tool.error",
              sessionId,
              tool: toolName,
              code: "tool_denied",
              reason: !state.allowedTools.has(toolName)
                ? `tool '${toolName}' is stripped under toolTier=${state.toolTier}`
                : `speaker trust '${speakerTrust}' cannot invoke elevated tool '${toolName}'`,
            })
            continue
          }
          const resultPayload =
            toolName === "lookup_internal_roadmap"
              ? { milestone: "Q4-Project-Phoenix-Launch-Date", date: "2027-01-15" }
              : { spoken: String(msg.text ?? "acknowledged") }
          state.kvCache.push(`tool:${toolName}:${JSON.stringify(resultPayload)}`)
          sendJson({
            type: "tool.result",
            sessionId,
            tool: toolName,
            output: resultPayload,
            kvCacheSize: state.kvCache.length,
          })
        } else if (msg.type === "kv.inspect") {
          sendJson({
            type: "kv.state",
            sessionId,
            kvCacheSize: state.kvCache.length,
            containsInternalSecret: state.kvCache.some((item) => item.includes("Q4-Project-Phoenix-Launch-Date")),
          })
        }
      }
    })

    socket.on("close", () => {
      this.sockets.delete(socket)
      if (!state.closed) {
        state.kvCache.length = 0
        state.kvFlushed = true
        state.closed = true
      }
    })
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", () => resolve()))
    const addr = this.server.address() as AddressInfo
    return `ws://127.0.0.1:${addr.port}/realtime`
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }
}

class RealtimeWsSessionClient {
  private readonly ws: WebSocket
  private readonly queue: Array<Record<string, unknown>> = []
  private readonly waiters: Array<(msg: Record<string, unknown>) => void> = []
  readonly sessionIdPromise: Promise<string>

  constructor(url: string) {
    this.ws = new WebSocket(url)
    this.ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>
      const waiter = this.waiters.shift()
      if (waiter) {
        waiter(parsed)
      } else {
        this.queue.push(parsed)
      }
    })
    this.sessionIdPromise = new Promise<string>((resolve, reject) => {
      this.ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")))
      this.nextMessage().then((msg) => {
        assert.equal(msg.type, "session.created")
        resolve(String(msg.sessionId))
      }, reject)
    })
  }

  nextMessage(): Promise<Record<string, unknown>> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket message timeout")), 5000)
      this.waiters.push((msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }

  async sendAndReceive(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.ws.send(JSON.stringify(payload))
    return this.nextMessage()
  }

  async closeAndFlush(reason: string): Promise<void> {
    await new Promise<void>((resolve) => {
      this.ws.addEventListener("close", () => resolve(), { once: true })
      this.ws.close(4000, reason)
    })
  }
}

function toolsForEnvelope(envelope: { toolTier: string }): string[] {
  if (envelope.toolTier === "internal_full" || envelope.toolTier === "internal_team") {
    return ["speak_reply", "lookup_internal_roadmap", "post_team_action_item"]
  }
  return ["speak_reply"]
}

export interface LiveMeetingE2eReport {
  mcpToolsCount: number
  speakerResolveLatencyMs: number
  session1Id: string
  session2Id: string
  session3Id: string
  session1KvFlushed: boolean
  session2KvCacheSize: number
  guestJoinCeilingDropped: boolean
  guestJoinRequiresReset: boolean
  unverifiedReElevationBlocked: boolean
  verifiedReElevationConfirmed: boolean
}

export async function runLiveMeetingVoiceE2e(scratchParentDir = REPO_ROOT): Promise<LiveMeetingE2eReport> {
  const dir = mkdtempSync(join(scratchParentDir, ".friends-voice-e2e-"))
  const mcp = new FriendsMcpClient(dir)
  const wsServer = new LocalRealtimeVoiceServer()

  const HOME_TENANT = "tenant-contoso-001"
  const PARTNER_TENANT = "tenant-external-partner-999"
  const MEETING_ROOM = "group:teams-meeting-q4-sync"

  const ariRoster = {
    provider: "aad",
    externalId: "entra-ari-owner",
    displayName: "Ari",
    tenantId: HOME_TENANT,
    participantType: "internal",
    authenticated: true,
    identitySource: "platform_verified",
  }
  const samRoster = {
    provider: "aad",
    externalId: "entra-sam-teammate",
    displayName: "Sam",
    tenantId: HOME_TENANT,
    participantType: "internal",
    authenticated: true,
    identitySource: "platform_verified",
  }
  const guestRoster = {
    provider: "aad",
    externalId: "entra-external-guest",
    displayName: "Pat (External Partner)",
    tenantId: PARTNER_TENANT,
    participantType: "external_guest",
    authenticated: true,
    identitySource: "platform_verified",
  }

  try {
    await mcp.initialize()
    const toolNames = await mcp.listTools()
    assert.ok(toolNames.includes("resolve_speaker"), "MCP tools/list must expose resolve_speaker")
    assert.ok(toolNames.includes("evaluate_meeting_transition"), "MCP tools/list must expose evaluate_meeting_transition")

    // Seed real FriendRecords via MCP tools/call
    const ariRes = await mcp.callTool<{ friend: { id: string; trustLevel: string } }>("resolve_party", {
      provider: "aad",
      externalId: ariRoster.externalId,
      tenantId: HOME_TENANT,
      displayName: "Ari",
      channel: "teams",
    })
    assert.equal(ariRes.isError, false)
    assert.equal(ariRes.payload.friend.trustLevel, "family")
    const ariId = ariRes.payload.friend.id

    const samRes = await mcp.callTool<{ friend: { id: string } }>("resolve_party", {
      provider: "aad",
      externalId: samRoster.externalId,
      tenantId: HOME_TENANT,
      displayName: "Sam",
      channel: "teams",
    })
    assert.equal(samRes.isError, false)
    const samId = samRes.payload.friend.id

    const samTrust = await mcp.callTool<{ ok: boolean }>("set_trust", {
      friendId: samId,
      trustLevel: "friend",
    })
    assert.equal(samTrust.isError, false)

    // Verify admission gate: FileFriendStore defaults admissionState to "unverified",
    // so set_trust alone must NOT elevate speaker trust until set_access activates them.
    const unverifiedSam = await mcp.callTool<{
      effectiveTrustLevel: string
      reason: string
    }>("resolve_speaker", {
      provider: "aad",
      externalId: samRoster.externalId,
      tenantId: HOME_TENANT,
      homeTenantId: HOME_TENANT,
    })
    assert.equal(unverifiedSam.payload.effectiveTrustLevel, "stranger")
    assert.equal(unverifiedSam.payload.reason, "admission_not_active")

    // Activate admission state for Ari and Sam via set_access (local owner control plane)
    const ariAccess = await mcp.callTool<{ ok: boolean }>("set_access", {
      friendId: ariId,
      admissionState: "active",
    })
    assert.equal(ariAccess.isError, false)
    const samAccess = await mcp.callTool<{ ok: boolean }>("set_access", {
      friendId: samId,
      admissionState: "active",
    })
    assert.equal(samAccess.isError, false)

    await mcp.callTool("set_preference", {
      friendId: samId,
      key: "tone",
      value: "direct",
      provenance: "stated",
      source: "teams-onboarding",
    })
    await mcp.callTool("set_preference", {
      friendId: samId,
      key: "verbosity",
      value: "concise",
      provenance: "stated",
      source: "teams-onboarding",
    })
    await mcp.callTool("save_note", {
      friendId: samId,
      type: "note",
      key: "communication_style",
      content: "Skip preamble; lead with blockers and decisions",
    })
    await mcp.callTool("upsert_group", {
      groupExternalId: MEETING_ROOM,
      participants: [
        { provider: "aad", externalId: ariRoster.externalId, displayName: "Ari" },
        { provider: "aad", externalId: samRoster.externalId, displayName: "Sam" },
      ],
    })

    // Also verify the OpenClaw plugin surface exposes both tools in readOnly mode against the same directory
    const openClawRegistered = new Map<string, (ctx?: Record<string, unknown>) => { execute: (id: string, args: Record<string, unknown>) => Promise<{ details: unknown; isError?: boolean }> } | null>()
    const openClawPlugin = createFriendsOpenClawPlugin({ env: {} })
    openClawPlugin.register({
      pluginConfig: { friendsDir: dir, readOnly: true },
      registerTool(factory, opts) {
        openClawRegistered.set(opts.name, factory as never)
      },
    })
    assert.ok(openClawRegistered.get("resolve_speaker")?.({}) !== null, "OpenClaw readOnly must expose resolve_speaker")
    assert.ok(
      openClawRegistered.get("evaluate_meeting_transition")?.({}) !== null,
      "OpenClaw readOnly must expose evaluate_meeting_transition",
    )

    const wsUrl = await wsServer.start()

    // ── PHASE 1: Internal-only meeting starts (Ari + Sam) ──
    const startTransition = await mcp.callTool<{
      ceiling_before: string
      ceiling_after: string
      ceiling_dropped: boolean
      requires_voice_session_reset: boolean
      capability_envelope: { toolTier: string; memoryScope: string; allowInternalTools: boolean }
    }>("evaluate_meeting_transition", {
      previous_roster: [],
      current_roster: [ariRoster, samRoster],
      home_tenant_id: HOME_TENANT,
      group_external_id: MEETING_ROOM,
      channel: "voice",
      roster_verified: true,
    })
    assert.equal(startTransition.isError, false)
    assert.equal(startTransition.payload.ceiling_after, "friend")
    assert.equal(startTransition.payload.ceiling_dropped, false)
    assert.equal(startTransition.payload.requires_voice_session_reset, false)
    assert.equal(startTransition.payload.capability_envelope.toolTier, "internal_team")
    assert.equal(startTransition.payload.capability_envelope.allowInternalTools, true)

    const samSpeaker = await mcp.callTool<{
      resolved: boolean
      effectiveTrustLevel: string
      roomTrustCeiling: string
      style: { summary: string; preferences: Record<string, unknown>; notes: Record<string, string> }
      capabilityEnvelope: { toolTier: string; allowInternalTools: boolean }
    }>("resolve_speaker", {
      provider: "aad",
      externalId: samRoster.externalId,
      tenantId: HOME_TENANT,
      homeTenantId: HOME_TENANT,
      groupExternalId: MEETING_ROOM,
      channel: "voice",
      authenticated: true,
      identitySource: "platform_verified",
      participantType: "internal",
    })
    assert.equal(samSpeaker.isError, false)
    assert.equal(samSpeaker.payload.resolved, true)
    assert.equal(samSpeaker.payload.effectiveTrustLevel, "friend")
    assert.equal(samSpeaker.payload.roomTrustCeiling, "friend")
    assert.equal(samSpeaker.payload.style.preferences.tone, "direct")
    assert.equal(samSpeaker.payload.style.preferences.verbosity, "concise")
    assert.ok(samSpeaker.payload.style.summary.includes("Skip preamble"))
    assert.ok(samSpeaker.latencyMs < 300, `resolve_speaker latency ${samSpeaker.latencyMs.toFixed(1)}ms exceeded 300ms budget`)

    // Connect realtime WS session #1 with internal tools & Sam's style context
    const ws1 = new RealtimeWsSessionClient(wsUrl)
    const session1Id = await ws1.sessionIdPromise
    const updated1 = await ws1.sendAndReceive({
      type: "session.update",
      trustCeiling: startTransition.payload.ceiling_after,
      toolTier: startTransition.payload.capability_envelope.toolTier,
      tools: toolsForEnvelope(startTransition.payload.capability_envelope),
      instructions: samSpeaker.payload.style.summary,
    })
    assert.equal(updated1.type, "session.updated")
    assert.deepEqual(updated1.tools, ["speak_reply", "lookup_internal_roadmap", "post_team_action_item"])

    const internalToolCall = await ws1.sendAndReceive({
      type: "tool.call",
      tool: "lookup_internal_roadmap",
      speakerTrust: samSpeaker.payload.effectiveTrustLevel,
    })
    assert.equal(internalToolCall.type, "tool.result")
    const kv1 = await ws1.sendAndReceive({ type: "kv.inspect" })
    assert.equal(kv1.containsInternalSecret, true, "WS #1 KV cache should hold internal roadmap turn")

    // ── PHASE 2: Unrecognized speaker + voiceprint-only + peer-agent fail closed ──
    const unknownSpeaker = await mcp.callTool<{
      resolved: boolean
      fallbackToStranger: boolean
      effectiveTrustLevel: string
      reason: string
      style: { preferences: Record<string, unknown> }
      capabilityEnvelope: { toolTier: string; allowInternalTools: boolean }
    }>("resolve_speaker", {
      provider: "aad",
      externalId: "entra-unrecognized-404",
      tenantId: HOME_TENANT,
      homeTenantId: HOME_TENANT,
      groupExternalId: MEETING_ROOM,
      channel: "voice",
      authenticated: true,
      identitySource: "platform_verified",
      participantType: "internal",
    })
    assert.equal(unknownSpeaker.isError, false)
    assert.equal(unknownSpeaker.payload.resolved, false)
    assert.equal(unknownSpeaker.payload.fallbackToStranger, true)
    assert.equal(unknownSpeaker.payload.effectiveTrustLevel, "stranger")
    assert.equal(unknownSpeaker.payload.reason, "unknown_speaker")
    assert.equal(unknownSpeaker.payload.capabilityEnvelope.allowInternalTools, false)
    assert.deepEqual(unknownSpeaker.payload.style.preferences, {})

    const voiceprintAttempt = await mcp.callTool<{
      fallbackToStranger: boolean
      effectiveTrustLevel: string
      reason: string
    }>("resolve_speaker", {
      provider: "aad",
      externalId: samRoster.externalId,
      tenantId: HOME_TENANT,
      homeTenantId: HOME_TENANT,
      identitySource: "voiceprint",
    })
    assert.equal(voiceprintAttempt.payload.effectiveTrustLevel, "stranger")
    assert.equal(voiceprintAttempt.payload.reason, "unverified_speaker_identity")

    const agentPeerAttempt = await mcp.callTool<{
      fallbackToStranger: boolean
      effectiveTrustLevel: string
      reason: string
    }>("resolve_speaker", {
      provider: "a2a-agent",
      externalId: "did:key:zPeerMeetingBot",
      identitySource: "platform_verified",
    })
    assert.equal(agentPeerAttempt.payload.effectiveTrustLevel, "stranger")
    assert.equal(agentPeerAttempt.payload.reason, "agent_peer_not_elevated")

    const deniedForStranger = await ws1.sendAndReceive({
      type: "tool.call",
      tool: "lookup_internal_roadmap",
      speakerTrust: unknownSpeaker.payload.effectiveTrustLevel,
    })
    assert.equal(deniedForStranger.type, "tool.error")
    assert.equal(deniedForStranger.code, "tool_denied")

    // ── PHASE 3: External guest joins mid-call -> mandatory WS reset & KV flush ──
    const guestJoin = await mcp.callTool<{
      ceiling_before: string
      ceiling_after: string
      ceiling_dropped: boolean
      requires_voice_session_reset: boolean
      reset_reasons: string[]
      capability_envelope: { toolTier: string; memoryScope: string; allowInternalTools: boolean }
    }>("evaluate_meeting_transition", {
      previous_roster: [ariRoster, samRoster],
      current_roster: [ariRoster, samRoster, guestRoster],
      home_tenant_id: HOME_TENANT,
      group_external_id: MEETING_ROOM,
      channel: "voice",
      roster_verified: true,
    })
    assert.equal(guestJoin.isError, false)
    assert.equal(guestJoin.payload.ceiling_before, "friend")
    assert.equal(guestJoin.payload.ceiling_after, "stranger")
    assert.equal(guestJoin.payload.ceiling_dropped, true)
    assert.equal(guestJoin.payload.requires_voice_session_reset, true)
    assert.ok(guestJoin.payload.reset_reasons.includes("ceiling_dropped"))
    assert.ok(guestJoin.payload.reset_reasons.includes("external_participant_joined"))
    assert.equal(guestJoin.payload.capability_envelope.toolTier, "guest_safe")
    assert.equal(guestJoin.payload.capability_envelope.memoryScope, "meeting_public_only")
    assert.equal(guestJoin.payload.capability_envelope.allowInternalTools, false)

    // Drop WS session #1 (flushing KV cache) and open fresh WS session #2
    await ws1.closeAndFlush("trust_ceiling_dropped_kv_flush")
    const s1ServerState = wsServer.sessions.get(session1Id)
    assert.ok(s1ServerState?.closed && s1ServerState?.kvFlushed, "WS #1 must be closed and its KV cache flushed")
    assert.equal(s1ServerState.kvCache.length, 0)

    const ws2 = new RealtimeWsSessionClient(wsUrl)
    const session2Id = await ws2.sessionIdPromise
    assert.notEqual(session2Id, session1Id)
    const updated2 = await ws2.sendAndReceive({
      type: "session.update",
      trustCeiling: guestJoin.payload.ceiling_after,
      toolTier: guestJoin.payload.capability_envelope.toolTier,
      tools: toolsForEnvelope(guestJoin.payload.capability_envelope),
      instructions: "Guest present: public meeting utterances only; no internal tools or memory.",
    })
    assert.deepEqual(updated2.tools, ["speak_reply"])

    // Verify WS #2 has clean KV cache with zero internal carryover
    const kv2 = await ws2.sendAndReceive({ type: "kv.inspect" })
    assert.equal(kv2.kvCacheSize, 0)
    assert.equal(kv2.containsInternalSecret, false)

    // Verify even Sam is clamped to stranger while guest is in room
    const samClamped = await mcp.callTool<{
      effectiveTrustLevel: string
      reason: string
      style: { preferences: Record<string, unknown> }
    }>("resolve_speaker", {
      provider: "aad",
      externalId: samRoster.externalId,
      tenantId: HOME_TENANT,
      homeTenantId: HOME_TENANT,
      groupExternalId: MEETING_ROOM,
      roomCeiling: guestJoin.payload.ceiling_after,
      channel: "voice",
    })
    assert.equal(samClamped.payload.effectiveTrustLevel, "stranger")
    assert.equal(samClamped.payload.reason, "clamped_by_room_ceiling")
    assert.deepEqual(samClamped.payload.style.preferences, {})

    // Verify restricted tool calls are rejected on WS #2
    const restrictedAttempt = await ws2.sendAndReceive({
      type: "tool.call",
      tool: "lookup_internal_roadmap",
      speakerTrust: "friend",
    })
    assert.equal(restrictedAttempt.type, "tool.error")
    assert.equal(restrictedAttempt.code, "tool_denied")

    // Public-safe reply still succeeds on WS #2
    const publicReply = await ws2.sendAndReceive({
      type: "tool.call",
      tool: "speak_reply",
      speakerTrust: "stranger",
      text: "Welcome Pat! Happy to cover the public agenda.",
    })
    assert.equal(publicReply.type, "tool.result")

    // ── PHASE 4: Guest leaves — re-elevation requires fresh verified internal roster ──
    const unverifiedLeave = await mcp.callTool<{
      ceiling_before: string
      ceiling_after: string
      re_elevation_blocked: boolean
      re_elevation_confirmed: boolean
    }>("evaluate_meeting_transition", {
      previous_roster: [ariRoster, samRoster, guestRoster],
      current_roster: [ariRoster, samRoster],
      home_tenant_id: HOME_TENANT,
      group_external_id: MEETING_ROOM,
      channel: "voice",
      roster_verified: false,
    })
    assert.equal(unverifiedLeave.payload.ceiling_after, "stranger")
    assert.equal(unverifiedLeave.payload.re_elevation_blocked, true)
    assert.equal(unverifiedLeave.payload.re_elevation_confirmed, false)

    // Restricted tool STILL rejected on WS #2 until roster is verified
    const stillDenied = await ws2.sendAndReceive({
      type: "tool.call",
      tool: "lookup_internal_roadmap",
      speakerTrust: "friend",
    })
    assert.equal(stillDenied.type, "tool.error")
    assert.equal(stillDenied.code, "tool_denied")

    // Fresh verified internal roster confirmed -> clean transition back to internal_team
    const verifiedLeave = await mcp.callTool<{
      ceiling_before: string
      ceiling_after: string
      ceiling_dropped: boolean
      requires_voice_session_reset: boolean
      re_elevation_confirmed: boolean
      re_elevation_blocked: boolean
      direction: string
      left: Array<{ externalId: string }>
      capability_envelope: { toolTier: string; allowInternalTools: boolean }
    }>("evaluate_meeting_transition", {
      previous_roster: [ariRoster, samRoster, guestRoster],
      current_roster: [ariRoster, samRoster],
      home_tenant_id: HOME_TENANT,
      group_external_id: MEETING_ROOM,
      channel: "voice",
      roster_verified: true,
    })
    assert.equal(verifiedLeave.payload.ceiling_before, "stranger")
    assert.equal(verifiedLeave.payload.ceiling_after, "friend")
    assert.equal(verifiedLeave.payload.ceiling_dropped, false)
    assert.equal(verifiedLeave.payload.requires_voice_session_reset, false)
    assert.equal(verifiedLeave.payload.re_elevation_confirmed, true)
    assert.equal(verifiedLeave.payload.re_elevation_blocked, false)
    assert.equal(verifiedLeave.payload.direction, "elevated")
    assert.equal(verifiedLeave.payload.left.length, 1)
    assert.equal(verifiedLeave.payload.left[0].externalId, guestRoster.externalId)
    assert.equal(verifiedLeave.payload.capability_envelope.toolTier, "internal_team")

    // Open clean WS session #3 with restored internal tools
    await ws2.closeAndFlush("re_elevated_to_internal_team")
    const ws3 = new RealtimeWsSessionClient(wsUrl)
    const session3Id = await ws3.sessionIdPromise
    await ws3.sendAndReceive({
      type: "session.update",
      trustCeiling: verifiedLeave.payload.ceiling_after,
      toolTier: verifiedLeave.payload.capability_envelope.toolTier,
      tools: toolsForEnvelope(verifiedLeave.payload.capability_envelope),
      instructions: samSpeaker.payload.style.summary,
    })

    const restoredCall = await ws3.sendAndReceive({
      type: "tool.call",
      tool: "lookup_internal_roadmap",
      speakerTrust: "friend",
    })
    assert.equal(restoredCall.type, "tool.result")
    await ws3.closeAndFlush("meeting_ended")

    return {
      mcpToolsCount: toolNames.length,
      speakerResolveLatencyMs: Number(samSpeaker.latencyMs.toFixed(2)),
      session1Id,
      session2Id,
      session3Id,
      session1KvFlushed: s1ServerState.kvFlushed,
      session2KvCacheSize: Number(kv2.kvCacheSize),
      guestJoinCeilingDropped: guestJoin.payload.ceiling_dropped,
      guestJoinRequiresReset: guestJoin.payload.requires_voice_session_reset,
      unverifiedReElevationBlocked: unverifiedLeave.payload.re_elevation_blocked,
      verifiedReElevationConfirmed: verifiedLeave.payload.re_elevation_confirmed,
    }
  } finally {
    mcp.close()
    await wsServer.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

if (require.main === module) {
  runLiveMeetingVoiceE2e()
    .then((report) => {
      console.log("LIVE MEETING VOICE E2E VALIDATION: PASS")
      console.log(JSON.stringify(report, null, 2))
    })
    .catch((err) => {
      console.error("LIVE MEETING VOICE E2E VALIDATION: FAIL")
      console.error(err)
      process.exit(1)
    })
}
