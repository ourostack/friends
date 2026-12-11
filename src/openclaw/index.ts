// OpenClaw plugin entry for `@ouro.bot/friends`.
//
// Single-base adapter: loads tool definitions directly from the canonical
// `actions/generated/mcp.json` (`getToolSchemas`) and dispatches every call
// straight through `dispatchTool` + `openFileBundle`, with zero duplicated
// schemas or tool logic.

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { openFileBundle } from "../file-bundle"
import { dispatchTool } from "../mcp/dispatch"
import { getToolSchemas } from "../mcp/schemas"
import type { McpToolSchema } from "../mcp/schemas"

export {
  OPENCLAW_ROLE_DEFINITIONS,
  projectTrustLevelToOpenClawRole,
  projectFriendToOpenClawRole,
  buildOpenClawGatewayRolesConfig,
} from "./role-projection"
export type {
  OpenClawRoleName,
  OpenClawInvitedPermission,
  OpenClawRoleSessionsPolicy,
  OpenClawRoleDefinition,
  OpenClawRoleProjectionReason,
  ProjectOpenClawRoleInput,
  ProjectedOpenClawRole,
  OpenClawGatewayRolesConfig,
  BuildOpenClawGatewayRolesOptions,
} from "./role-projection"

export interface OpenClawPluginConfig {
  friendsDir?: string
  readOnly?: boolean
}

export interface OpenClawToolContext {
  friendsDir?: string
  workspaceDir?: string
  readOnly?: boolean
}

export interface OpenClawToolExecutionResult {
  content: Array<{ type: "text"; text: string }>
  details: unknown
  isError?: boolean
}

export interface OpenClawRegisteredTool {
  name: string
  label: string
  description: string
  parameters: McpToolSchema["inputSchema"]
  execute(
    toolCallIdOrParams?: string | Record<string, unknown>,
    maybeParams?: Record<string, unknown>,
  ): Promise<OpenClawToolExecutionResult>
}

export type OpenClawToolFactory = (context?: OpenClawToolContext) => OpenClawRegisteredTool | null

export interface OpenClawPluginApi {
  pluginConfig?: OpenClawPluginConfig
  config?: {
    friendsDir?: string
    readOnly?: boolean
    plugins?: {
      entries?: Record<string, { config?: OpenClawPluginConfig }>
    }
  }
  registerTool(factory: OpenClawToolFactory, options: { name: string }): void
}

export interface FriendsOpenClawPlugin {
  id: string
  name: string
  version: string
  description: string
  tools: readonly string[]
  register(api: OpenClawPluginApi): void
}

interface OpenClawManifest {
  id: string
  name: string
  description: string
}

interface PackageMetadata {
  version: string
  description: string
}

const MANIFEST_PATH = join(__dirname, "..", "..", "openclaw.plugin.json")
const PACKAGE_PATH = join(__dirname, "..", "..", "package.json")

/** Read-only Friends tools that remain enabled when `readOnly: true` is set. */
export const FRIENDS_OPENCLAW_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "resolve_party",
  "describe_trust",
  "assess_standing",
  "explain_standing",
  "get_friend",
  "list_friends",
  "whoami",
  "channel_caps",
  "resolve_room",
  "resolve_speaker",
  "evaluate_meeting_transition",
  "evaluate_room_scopes",
  "list_shares",
  "get_mission",
  "list_missions",
  "get_coordination",
])

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Resolve Friends plugin config from OpenClaw's `PluginApi` shape
 * (`api.pluginConfig`, `api.config.plugins.entries.friends.config`, or flat
 * config in lightweight hosts).
 */
export function resolveFriendsOpenClawConfig(api: OpenClawPluginApi): OpenClawPluginConfig {
  if (api.pluginConfig !== undefined) return api.pluginConfig
  const entryConfig = api.config?.plugins?.entries?.friends?.config
  if (entryConfig !== undefined) return entryConfig
  if (api.config !== undefined && (api.config.friendsDir !== undefined || api.config.readOnly !== undefined)) {
    return { friendsDir: api.config.friendsDir, readOnly: api.config.readOnly }
  }
  return {}
}

function resolveFriendsDir(
  context: OpenClawToolContext,
  config: OpenClawPluginConfig,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const explicit =
    nonEmptyString(context.friendsDir) ??
    nonEmptyString(config.friendsDir) ??
    nonEmptyString(env.FRIENDS_DIR)
  if (explicit !== undefined) return explicit
  const workspaceDir = nonEmptyString(context.workspaceDir)
  return workspaceDir !== undefined ? join(workspaceDir, ".friends") : undefined
}

function isReadOnly(context: OpenClawToolContext, config: OpenClawPluginConfig): boolean {
  if (typeof context.readOnly === "boolean") return context.readOnly
  return config.readOnly === true
}

function normalizeArgs(
  first?: string | Record<string, unknown>,
  second?: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof first === "string" || first === undefined) {
    return second ?? {}
  }
  return first
}

function createTool(
  schema: McpToolSchema,
  api: OpenClawPluginApi,
  context: OpenClawToolContext,
  env: NodeJS.ProcessEnv,
): OpenClawRegisteredTool | null {
  const config = resolveFriendsOpenClawConfig(api)
  if (isReadOnly(context, config) && !FRIENDS_OPENCLAW_READ_ONLY_TOOLS.has(schema.name)) {
    return null
  }
  const friendsDir = resolveFriendsDir(context, config, env)

  return {
    name: schema.name,
    label: schema.name,
    description: schema.description,
    parameters: schema.inputSchema,
    async execute(
      toolCallIdOrParams?: string | Record<string, unknown>,
      maybeParams?: Record<string, unknown>,
    ): Promise<OpenClawToolExecutionResult> {
      if (friendsDir === undefined) {
        const details = {
          status: "error",
          code: "missing_friends_dir",
          message: "friends OpenClaw plugin requires friendsDir, workspaceDir, or FRIENDS_DIR",
        }
        return {
          content: [{ type: "text", text: JSON.stringify(details) }],
          details,
          isError: true,
        }
      }
      const args = normalizeArgs(toolCallIdOrParams, maybeParams)
      const selfAgentId = nonEmptyString(env.FRIENDS_AGENT_ID)
      try {
        const { store, grants, roomGrants, missions, audit } = openFileBundle(friendsDir)
        const dispatched = await dispatchTool(
          store,
          schema.name,
          args,
          grants,
          missions,
          audit,
          selfAgentId !== undefined ? { selfAgentId } : undefined,
          roomGrants,
        )
        return {
          content: [{ type: "text", text: JSON.stringify(dispatched.result) }],
          details: dispatched.result,
          ...(dispatched.isError ? { isError: true } : {}),
        }
      } catch (error) {
        /* v8 ignore next -- defensive: non-Error throw is unreachable; tests inject Error @preserve */
        const message = error instanceof Error ? error.message : String(error)
        const details = { ok: false, status: "tool_failed", message }
        return {
          content: [{ type: "text", text: JSON.stringify(details) }],
          details,
          isError: true,
        }
      }
    },
  }
}

export function createFriendsOpenClawPlugin(options: { env?: NodeJS.ProcessEnv } = {}): FriendsOpenClawPlugin {
  const env = options.env ?? process.env
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as OpenClawManifest
  const pkg = JSON.parse(readFileSync(PACKAGE_PATH, "utf8")) as PackageMetadata
  const schemas = getToolSchemas()

  return {
    id: manifest.id,
    name: manifest.name,
    version: pkg.version,
    description: manifest.description,
    tools: Object.freeze(schemas.map((schema) => schema.name)),
    register(api: OpenClawPluginApi): void {
      for (const schema of schemas) {
        api.registerTool((context: OpenClawToolContext = {}) => createTool(schema, api, context, env), {
          name: schema.name,
        })
      }
    },
  }
}

export default createFriendsOpenClawPlugin()
