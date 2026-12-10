import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { PassThrough } from "node:stream"
import { existsSync, rmSync, readFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

import { runMain } from "../mcp/run-main"

// Yield through a real timer tick (timers phase), not just setImmediate. The
// server dispatches via `void handleRequest(...)`, which awaits the store; a
// FileFriendStore resolves a lookup — and the audit sink appends — with real
// fs/promises I/O. A tight setImmediate-only poll loop runs in the check phase
// and can starve those pending I/O callbacks on a loaded runner (e.g. CI), so
// the response/audit write never lands within the budget. A setTimeout(0)
// sequences after the poll phase and lets the awaited fs chain settle
// deterministically. (Mirrors the harness in mcp-server.test.ts.)
const flush = () => new Promise((r) => setTimeout(r, 0))
const responseTimeoutMs = 5_000

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + responseTimeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${description}`)
    await flush()
  }
}

interface Captured {
  out: string
}

function harness() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const cap: Captured = { out: "" }
  stdout.on("data", (chunk: Buffer) => {
    cap.out += chunk.toString("utf-8")
  })
  return { stdin, stdout, cap }
}

function frame(msg: Record<string, unknown>): string {
  const body = JSON.stringify(msg)
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
}

const dirs: string[] = []
function tmpDir(suffix: string): string {
  const d = join(tmpdir(), `friends-runmain-${suffix}-${Math.random().toString(36).slice(2)}`)
  dirs.push(d)
  return d
}

describe("runMain", () => {
  let onError: ReturnType<typeof vi.fn>

  beforeEach(() => {
    onError = vi.fn()
  })

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it("constructs a FileFriendStore from --dir and serves requests, wiring the sibling _grants/ + _missions/", async () => {
    const { stdin, stdout, cap } = harness()
    const dir = tmpDir("flag")
    const server = runMain(["node", "bin.js", "--dir", dir], {}, { stdin, stdout, onError })
    expect(server).not.toBeNull()
    expect(onError).not.toHaveBeenCalled()
    expect(existsSync(dir)).toBe(true) // FileFriendStore mkdirs the path
    // openFileBundle wires the sibling collections — proving missions is threaded.
    expect(existsSync(join(dir, "_grants"))).toBe(true)
    expect(existsSync(join(dir, "_missions"))).toBe(true)

    stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }))
    await waitFor(() => cap.out.includes("protocolVersion"), "initialize response")
    expect(cap.out).toContain("protocolVersion")
    expect(cap.out).toContain("friends-mcp-server")
    server!.stop()
    stdin.destroy()
    stdout.destroy()
  })

  it("wires the control-plane audit sink end-to-end: a live set_trust writes one record to _audit/control.jsonl (finding 3)", async () => {
    const { stdin, stdout, cap } = harness()
    const dir = tmpDir("audit")
    const server = runMain(["node", "bin.js", "--dir", dir], {}, { stdin, stdout, onError })
    expect(server).not.toBeNull()

    // Onboard an agent peer (so there is a friend to mutate), then set its trust.
    stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "onboard_agent", arguments: { name: "Bot", agentId: "peer-1" } } }))
    await waitFor(() => cap.out.includes("\"id\":1"), "onboard_agent response")
    const onboardRes = cap.out.match(/\{"jsonrpc":"2\.0","id":1.*?\}\}(?=Content-Length|$)/s)
    expect(onboardRes).not.toBeNull()
    const friendId = JSON.parse(JSON.parse(onboardRes![0]).result.content[0].text).id as string

    cap.out = ""
    stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "set_trust", arguments: { friendId, trustLevel: "friend" } } }))
    await waitFor(() => cap.out.includes("\"id\":2"), "set_trust response")

    // The append is best-effort after store.put; give the fs/promises chain a beat.
    const auditFile = join(dir, "_audit", "control.jsonl")
    await waitFor(() => existsSync(auditFile), "control-plane audit record")
    expect(existsSync(auditFile)).toBe(true)
    const lines = readFileSync(auditFile, "utf-8").trim().split("\n").filter(Boolean)
    expect(lines).toHaveLength(1)
    const rec = JSON.parse(lines[0]) as { action: string; targetId: string; level: string; actor: string; originSense: string }
    expect(rec).toMatchObject({ action: "set_trust", targetId: friendId, level: "friend", actor: "agent:stdio", originSense: "stdio" })

    server!.stop()
    stdin.destroy()
    stdout.destroy()
  })

  it("falls back to FRIENDS_DIR from the environment when no flag is given", async () => {
    const { stdin, stdout } = harness()
    const dir = tmpDir("env")
    const server = runMain(["node", "bin.js"], { FRIENDS_DIR: dir }, { stdin, stdout, onError })
    expect(server).not.toBeNull()
    expect(onError).not.toHaveBeenCalled()
    expect(existsSync(dir)).toBe(true)
    server!.stop()
    stdin.destroy()
    stdout.destroy()
  })

  it("threads FRIENDS_AGENT_ID as controlContext.selfAgentId for outbound envelopes (#224)", async () => {
    const { stdin, stdout, cap } = harness()
    const dir = tmpDir("agentid")
    const server = runMain(
      ["node", "bin.js", "--dir", dir],
      { FRIENDS_AGENT_ID: "did:key:zConfiguredSelf" },
      { stdin, stdout, onError },
    )
    expect(server).not.toBeNull()

    stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "onboard_agent", arguments: { name: "Peer", agentId: "peer-1", trustLevel: "friend" } } }))
    await waitFor(() => cap.out.includes("\"id\":1"), "onboard_agent response")
    cap.out = ""

    stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "record_mission", arguments: { missionKey: "M-1" } } }))
    await waitFor(() => cap.out.includes("\"id\":2"), "record_mission response")
    const missionId = JSON.parse(JSON.parse(cap.out.slice(cap.out.indexOf("{"))).result.content[0].text).id as string
    cap.out = ""

    stdin.write(frame({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "coordinate", arguments: { missionId, toAgentId: "peer-1", intent: "request" } } }))
    await waitFor(() => cap.out.includes("\"id\":3"), "coordinate response")
    const coord = JSON.parse(JSON.parse(cap.out.slice(cap.out.indexOf("{"))).result.content[0].text) as { ok: boolean; envelope: { fromAgentId: string } }
    expect(coord.ok).toBe(true)
    expect(coord.envelope.fromAgentId).toBe("did:key:zConfiguredSelf")

    server!.stop()
    stdin.destroy()
    stdout.destroy()
  })

  it("prefers the --dir flag over FRIENDS_DIR when both are present", async () => {
    const { stdin, stdout } = harness()
    const flagDir = tmpDir("flagwins")
    const envDir = tmpDir("envloses")
    const server = runMain(["node", "bin.js", "--dir", flagDir], { FRIENDS_DIR: envDir }, { stdin, stdout, onError })
    expect(server).not.toBeNull()
    expect(existsSync(flagDir)).toBe(true)
    expect(existsSync(envDir)).toBe(false) // env dir never constructed
    server!.stop()
    stdin.destroy()
    stdout.destroy()
  })

  it("calls onError and constructs nothing when neither flag nor env is provided", () => {
    const { stdin, stdout } = harness()
    const server = runMain(["node", "bin.js"], {}, { stdin, stdout, onError })
    expect(server).toBeNull()
    expect(onError).toHaveBeenCalledTimes(1)
    // The message leads with its stable code, missing-dir.
    expect(onError.mock.calls[0][0]).toBe("missing-dir: friends-mcp requires --dir <path> or FRIENDS_DIR")
    stdin.destroy()
    stdout.destroy()
  })

  it("calls onError when --dir is the last arg with no value", () => {
    const { stdin, stdout } = harness()
    const server = runMain(["node", "bin.js", "--dir"], {}, { stdin, stdout, onError })
    expect(server).toBeNull()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0]).toBe("missing-dir: friends-mcp requires --dir <path> or FRIENDS_DIR")
    stdin.destroy()
    stdout.destroy()
  })

  it("refuses an argument it doesn't know with unknown-door, and constructs nothing", () => {
    const { stdin, stdout } = harness()
    const dir = tmpDir("unknown")
    for (const argv of [["--help"], ["--dir", dir, "serve"], ["--verbose", "--dir", dir]]) {
      onError.mockClear()
      const server = runMain(["node", "bin.js", ...argv], {}, { stdin, stdout, onError })
      expect(server).toBeNull()
      expect(onError).toHaveBeenCalledTimes(1)
      const unknown = argv.find((a) => a !== "--dir" && a !== dir)
      expect(onError.mock.calls[0][0]).toBe(`unknown-door: friends-mcp takes only --dir <path>, not '${unknown}'`)
    }
    expect(existsSync(dir)).toBe(false)
    stdin.destroy()
    stdout.destroy()
  })
})
