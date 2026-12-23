// MCP tool schemas for the friends server.
//
// The tool list is generated. `actions/friends.actions.mts` declares each tool once (its name, description and input),
// and `ouro-actions generate` writes `actions/generated/mcp.json`, the one MCP door this server serves. CI's
// `compare-mcp` fails when the served list drifts from the declarations.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { emitNervesEvent } from "../observability"

export interface McpToolSchema {
  name: string
  description: string
  inputSchema: {
    type: "object"
    properties: Record<string, unknown>
    required?: string[]
  }
  _meta?: Record<string, unknown>
}

/** Tools that change who the agent trusts or may share with, by the arguments that do it (true: every call). A harness that reads this
 * `_meta` key, as Ouro does, refuses the call unless the person asking has Family trust. */
const NEEDS_FAMILY = "ouro.bot/needs-family"
const TRUST_CHANGES = new Map<string, true | string[]>([
  ["set_trust", true],
  ["set_access", true],
  ["connect_to", true],
  ["onboard_agent", ["trustLevel"]],
  // Whoever writes from an id gets the trust of the record that holds it.
  ["link_identity", true],
  ["unlink_identity", true],
  ["grant_share", true],
])

// Beside dist/ in the published package (`files` in package.json), and beside src/ in the repository.
const MCP_DOOR = join(__dirname, "..", "..", "actions", "generated", "mcp.json")

export function getToolSchemas(): McpToolSchema[] {
  emitNervesEvent({
    component: "clients",
    event: "clients.mcp_tool_schemas",
    message: "listed friends mcp tool schemas",
    meta: {},
  })

  const door = JSON.parse(readFileSync(MCP_DOOR, "utf8")) as { tools: McpToolSchema[] }
  return door.tools.map((tool) => {
    const needs = TRUST_CHANGES.get(tool.name)
    return needs === undefined ? tool : { ...tool, _meta: { ...tool._meta, [NEEDS_FAMILY]: needs } }
  })
}
