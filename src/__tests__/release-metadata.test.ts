import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.38"
const expectedChanges = [
  "Add Scoped Room Grants across the Rust core (crates/ouro-friends room_grants and FileRoomGrantStore), WebAssembly bridge (isGrantableRoomScope, isSealedRoomScope, isRoomGrantEffective, evaluateRoomScopes), TypeScript library (grantRoomScope, revokeRoomScope, evaluateRoomScopes, FileRoomGrantStore), MCP/Ouro AX/OpenClaw surfaces (grant_room_scope, revoke_room_scope, evaluate_room_scopes; 39 tools total), and cross-language golden vectors (fixtures/golden/room-grants.json): external joiners default fail-closed, verified active human family owners can unlock named read-only project scopes with optional participant allowlists and TTL/expiry while structurally sealing private_1on1, wildcards, global internal notes, and mutating tools, any unapproved external joiner drops active room scopes immediately and triggers evaluate_meeting_transition room_scope_invalidated voice resets, and revocation or TTL expiry immediately seals scopes back to default.",
]

describe("release metadata", () => {
  it("names one exact unused immutable prerelease and its changes", () => {
    const packageJson = JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as { version: string }
    const packageLock = JSON.parse(readFileSync(`${root}/package-lock.json`, "utf8")) as {
      version: string
      packages: Record<string, { version?: string }>
    }
    const changelog = JSON.parse(readFileSync(`${root}/changelog.json`, "utf8")) as {
      versions: Array<{ version: string; changes: string[] }>
    }

    expect(packageJson.version).toBe(expectedVersion)
    expect(packageLock.version).toBe(expectedVersion)
    expect(packageLock.packages[""].version).toBe(expectedVersion)
    expect(changelog.versions[0]).toEqual({
      version: expectedVersion,
      changes: expectedChanges,
    })
  })
})
