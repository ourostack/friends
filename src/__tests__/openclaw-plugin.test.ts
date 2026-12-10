import { describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import friendsOpenClawPlugin, {
  FRIENDS_OPENCLAW_READ_ONLY_TOOLS,
  OPENCLAW_ROLE_DEFINITIONS,
  buildOpenClawGatewayRolesConfig,
  createFriendsOpenClawPlugin,
  projectFriendToOpenClawRole,
  projectTrustLevelToOpenClawRole,
  resolveFriendsOpenClawConfig,
} from "../openclaw"
import type { OpenClawPluginApi, OpenClawToolContext, OpenClawToolFactory } from "../openclaw"
import { getToolSchemas } from "../mcp/schemas"
import type { FriendRecord } from "../types"

const repoRoot = join(__dirname, "..", "..")

function makeFriend(overrides: Partial<FriendRecord> = {}): FriendRecord {
  return {
    id: "friend-1",
    name: "Alex",
    trustLevel: "friend",
    admissionState: "active",
    externalIds: [],
    tenantMemberships: [],
    toolPreferences: {},
    notes: {},
    totalTokens: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    schemaVersion: 2,
    ...overrides,
  }
}

function createMockApi(overrides: Partial<OpenClawPluginApi> = {}): {
  api: OpenClawPluginApi
  registered: Map<string, OpenClawToolFactory>
  resolve(name: string, context?: OpenClawToolContext): ReturnType<OpenClawToolFactory>
} {
  const registered = new Map<string, OpenClawToolFactory>()
  const api: OpenClawPluginApi = {
    ...overrides,
    registerTool(factory, options) {
      registered.set(options.name, factory)
    },
  }
  return {
    api,
    registered,
    resolve(name, context) {
      const factory = registered.get(name)
      return factory ? factory(context) : null
    },
  }
}

describe("openclaw.plugin.json manifest lockstep", () => {
  it("matches package.json version, description, and canonical MCP tool schemas", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      version: string
      description: string
      files: string[]
      exports: Record<string, unknown>
      openclaw?: { extensions?: string[] }
    }
    const manifest = JSON.parse(readFileSync(join(repoRoot, "openclaw.plugin.json"), "utf8")) as {
      id: string
      name: string
      entry: string
      description: string
      contracts: { tools: string[] }
      configSchema: { type: string; additionalProperties: boolean }
    }
    const canonicalNames = getToolSchemas().map((s) => s.name)

    expect(manifest.id).toBe("friends")
    expect(manifest.description).toBe(pkg.description)
    expect(manifest.entry).toBe("dist/openclaw/index.js")
    expect(manifest.contracts.tools).toEqual(canonicalNames)
    expect(manifest.configSchema.type).toBe("object")
    expect(manifest.configSchema.additionalProperties).toBe(false)
    expect(pkg.files).toContain("openclaw.plugin.json")
    expect(pkg.exports["./openclaw"]).toBeDefined()
    expect(pkg.openclaw?.extensions).toEqual([`./${manifest.entry}`])
    expect(friendsOpenClawPlugin.id).toBe("friends")
    expect(friendsOpenClawPlugin.version).toBe(pkg.version)
    expect(friendsOpenClawPlugin.tools).toEqual(canonicalNames)
  })
})

describe("OpenClaw role projection from Friends trust ladder", () => {
  it("maps active human trust tiers onto OpenClaw gateway roles without ever granting operator.admin", () => {
    const family = projectTrustLevelToOpenClawRole({ trustLevel: "family", admissionState: "active" })
    expect(family.role).toBe("maintainer")
    expect(family.admitted).toBe(true)
    expect(family.reason).toBe("trust_family")
    expect(family.definition.sessions.others).toBe("write")
    expect(family.definition.scopes).toContain("operator.write")
    expect(family.definition.scopes).not.toContain("operator.admin")

    const friend = projectTrustLevelToOpenClawRole({ trustLevel: "friend" })
    expect(friend.role).toBe("member")
    expect(friend.admitted).toBe(true)
    expect(friend.reason).toBe("trust_friend")
    expect(friend.definition.sessions.invitedPermission).toBe("workspace")
    expect(friend.definition.scopes).toContain("operator.sessions.write")

    const acquaintance = projectTrustLevelToOpenClawRole({ trustLevel: "acquaintance", admissionState: "active" })
    expect(acquaintance.role).toBe("collaborator")
    expect(acquaintance.admitted).toBe(true)
    expect(acquaintance.reason).toBe("trust_acquaintance")
    expect(acquaintance.definition.sessions.invitedPermission).toBe("read-only")
    expect(acquaintance.definition.sandbox).toBe("required")

    const stranger = projectTrustLevelToOpenClawRole({ trustLevel: "stranger", admissionState: "active" })
    expect(stranger.role).toBe("guest")
    expect(stranger.admitted).toBe(false)
    expect(stranger.reason).toBe("untrusted_or_unknown")
    expect(stranger.definition.scopes).toEqual([])
    expect(stranger.definition.sandbox).toBe("required")

    const missing = projectTrustLevelToOpenClawRole({})
    expect(missing.role).toBe("guest")
    expect(missing.admitted).toBe(false)
    expect(missing.reason).toBe("untrusted_or_unknown")
  })

  it("fails closed on revoked/unverified admission states and agent peers", () => {
    const revoked = projectTrustLevelToOpenClawRole({ trustLevel: "family", admissionState: "revoked" })
    expect(revoked.role).toBe("guest")
    expect(revoked.admitted).toBe(false)
    expect(revoked.reason).toBe("admission_not_active")

    const unverified = projectTrustLevelToOpenClawRole({ trustLevel: "friend", admissionState: "unverified" })
    expect(unverified.role).toBe("guest")
    expect(unverified.admitted).toBe(false)
    expect(unverified.reason).toBe("admission_not_active")

    const peer = projectFriendToOpenClawRole(makeFriend({ trustLevel: "family", kind: "agent" }))
    expect(peer.role).toBe("guest")
    expect(peer.admitted).toBe(false)
    expect(peer.reason).toBe("agent_peer_not_human_operator")
    expect(OPENCLAW_ROLE_DEFINITIONS.guest.scopes).toEqual([])
  })

  it("projects verified GitHub externalIds fail-closed and ignores importedExternalIds", () => {
    const records: FriendRecord[] = [
      makeFriend({
        id: "f-family",
        trustLevel: "family",
        externalIds: [
          { provider: "github", externalId: "  Octocat  ", linkedAt: "2026-12-01T00:00:00.000Z" },
          { provider: "github", externalId: "   ", linkedAt: "2026-12-01T00:00:00.000Z" },
          { provider: "aad", externalId: "aad-1", linkedAt: "2026-12-01T00:00:00.000Z" },
        ],
      }),
      makeFriend({
        id: "f-friend",
        trustLevel: "friend",
        externalIds: [{ provider: "github", externalId: "teammate", linkedAt: "2026-12-01T00:00:00.000Z" }],
        importedExternalIds: [
          {
            provider: "github",
            externalId: "spoofed-imported",
            assertedBy: { agentId: "peer-1" },
            importedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      }),
      // Duplicate GitHub login with stricter trust must win over a higher-privilege claim.
      makeFriend({
        id: "f-revoked-dup",
        trustLevel: "family",
        admissionState: "revoked",
        externalIds: [{ provider: "github", externalId: "octocat", linkedAt: "2026-12-01T00:00:00.000Z" }],
      }),
      // Higher-privilege duplicate AFTER a lower-privilege entry must NOT elevate it.
      makeFriend({
        id: "f-late-elevate",
        trustLevel: "family",
        admissionState: "active",
        externalIds: [{ provider: "github", externalId: "octocat", linkedAt: "2026-12-01T00:00:00.000Z" }],
      }),
    ]

    const cfg = buildOpenClawGatewayRolesConfig(records, { agents: ["main"] })
    expect(cfg.default).toBe("guest")
    expect(cfg.assignments.byGithubLogin).toEqual({
      octocat: "guest",
      teammate: "member",
    })
    expect(cfg.assignments.byGithubLogin["spoofed-imported"]).toBeUndefined()
    expect(cfg.definitions.maintainer.agents).toEqual(["main"])
    expect(cfg.definitions.member.agents).toEqual(["main"])
    expect(cfg.definitions.collaborator.agents).toEqual(["main"])
    expect(cfg.definitions.guest.agents).toBeUndefined()

    const noAgentsCfg = buildOpenClawGatewayRolesConfig([])
    expect(noAgentsCfg.definitions.maintainer.agents).toBeUndefined()
  })
})

describe("Friends OpenClaw plugin registration and execution", () => {
  it("resolves config across pluginConfig, entries.friends.config, flat config, and empty default", () => {
    const { api: a1 } = createMockApi({ pluginConfig: { friendsDir: "/a", readOnly: true } })
    expect(resolveFriendsOpenClawConfig(a1)).toEqual({ friendsDir: "/a", readOnly: true })

    const { api: a2 } = createMockApi({
      config: { plugins: { entries: { friends: { config: { friendsDir: "/b" } } } } },
    })
    expect(resolveFriendsOpenClawConfig(a2)).toEqual({ friendsDir: "/b" })

    const { api: a3 } = createMockApi({ config: { friendsDir: "/c", readOnly: false } })
    expect(resolveFriendsOpenClawConfig(a3)).toEqual({ friendsDir: "/c", readOnly: false })

    const { api: a4 } = createMockApi({ config: { readOnly: true } })
    expect(resolveFriendsOpenClawConfig(a4)).toEqual({ friendsDir: undefined, readOnly: true })

    const { api: a5 } = createMockApi({ config: {} })
    expect(resolveFriendsOpenClawConfig(a5)).toEqual({})

    const { api: a6 } = createMockApi({})
    expect(resolveFriendsOpenClawConfig(a6)).toEqual({})
  })

  it("registers all 34 canonical tools and runs real store operations via OpenClaw PluginApi", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-openclaw-"))
    try {
      const { api, registered, resolve } = createMockApi({ pluginConfig: { friendsDir: dir } })
      const plugin = createFriendsOpenClawPlugin({ env: {} })
      plugin.register(api)
      expect(registered.size).toBe(getToolSchemas().length)

      // Call with OpenClaw (toolCallId, params) signature.
      const resolveParty = resolve("resolve_party")
      expect(resolveParty).not.toBeNull()
      const party = await resolveParty!.execute("call-1", {
        provider: "github",
        externalId: "alex-dev",
        displayName: "Alex",
        channel: "cli",
      })
      expect(party.isError).toBeUndefined()
      expect((party.details as { friend: { name: string } }).friend.name).toBe("Alex")

      // Call with direct (params) signature, (toolCallId) only, and zero-arg execute().
      const listFriends = resolve("list_friends")
      const listed = await listFriends!.execute({})
      expect(listed.isError).toBeUndefined()
      expect(Array.isArray(listed.details)).toBe(true)
      expect((listed.details as unknown[]).length).toBe(1)

      const listedNoArgs = await listFriends!.execute("call-2")
      expect(listedNoArgs.isError).toBeUndefined()

      const listedUndefined = await listFriends!.execute()
      expect(listedUndefined.isError).toBeUndefined()

      // Mutating call error propagates isError cleanly.
      const badTrust = await resolve("set_trust")!.execute("call-3", {
        friendId: "missing",
        trustLevel: "not-a-tier",
      })
      expect(badTrust.isError).toBe(true)

      // FRIENDS_DIR env fallback and workspaceDir/.friends fallback.
      const { api: envApi, resolve: envResolve } = createMockApi({})
      createFriendsOpenClawPlugin({ env: { FRIENDS_DIR: dir } }).register(envApi)
      const envList = await envResolve("list_friends")!.execute("call-env", {})
      expect(envList.isError).toBeUndefined()

      const wsDir = mkdtempSync(join(tmpdir(), "friends-openclaw-ws-"))
      try {
        const { api: wsApi, resolve: wsResolve } = createMockApi({})
        createFriendsOpenClawPlugin({ env: {} }).register(wsApi)
        const wsList = await wsResolve("list_friends", { workspaceDir: wsDir })!.execute("call-ws", {})
        expect(wsList.isError).toBeUndefined()
      } finally {
        rmSync(wsDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("enforces readOnly filtering and returns missing_friends_dir when no directory is configured", async () => {
    const { api, resolve } = createMockApi({ pluginConfig: { readOnly: true } })
    createFriendsOpenClawPlugin({ env: {} }).register(api)

    for (const schema of getToolSchemas()) {
      const resolved = resolve(schema.name, {})
      if (FRIENDS_OPENCLAW_READ_ONLY_TOOLS.has(schema.name)) {
        expect(resolved).not.toBeNull()
      } else {
        expect(resolved).toBeNull()
      }
    }

    // Per-turn context.readOnly overrides pluginConfig.readOnly.
    expect(resolve("set_trust", { readOnly: false })).not.toBeNull()

    // Missing directory returns structured error instead of throwing.
    const missing = await resolve("list_friends", { friendsDir: "   " })!.execute("call-miss", {})
    expect(missing.isError).toBe(true)
    expect((missing.details as { code: string }).code).toBe("missing_friends_dir")
  })

  it("threads FRIENDS_AGENT_ID and catches store errors as structured tool_failed results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-openclaw-err-"))
    try {
      const { api, resolve } = createMockApi({ pluginConfig: { friendsDir: dir } })
      createFriendsOpenClawPlugin({ env: { FRIENDS_AGENT_ID: "did:key:zOpenClawSelf" } }).register(api)

      await resolve("onboard_agent")!.execute("c1", { name: "Peer", agentId: "peer-1", trustLevel: "friend" })
      const rec = await resolve("record_mission")!.execute("c2", { missionKey: "OC-1" })
      const missionId = (rec.details as { id: string }).id
      const coord = await resolve("coordinate")!.execute("c3", { missionId, toAgentId: "peer-1", intent: "request" })
      expect(coord.isError).toBeUndefined()
      expect((coord.details as { envelope: { fromAgentId: string } }).envelope.fromAgentId).toBe("did:key:zOpenClawSelf")

      // Corrupt a mission file on disk -> structured tool_failed instead of unhandled throw.
      const { writeFileSync } = await import("node:fs")
      writeFileSync(join(dir, "_missions", `${missionId}.json`), "{corrupt")
      const failed = await resolve("get_mission")!.execute("c4", { missionId })
      expect(failed.isError).toBe(true)
      expect(failed.details).toMatchObject({ ok: false, status: "tool_failed" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
