import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.36"
const expectedChanges = [
  "Harden bad-input, unreadable-store, and mission-coordination handling (#215, #224): list_friends and list_missions validate trust, kind, and non-negative integer limit; resolve_room returns invalid for blank groupExternalId and not_found when no room members exist; upsertGroupContextParticipants rejects missing string externalId; FileFriendStore (and Rust FileFriendStore) propagate non-ENOENT directory read failures and readJson I/O errors; FileMissionStore writes atomically and surfaces corrupt or mismatched mission files instead of swallowing them or forking duplicates; prepareCoordination and importCoordination require and log proposedAssignee on handoffs, bound coordination issuedAt against malformed and far-future timestamps (and thread clock/skew options through the A2A adapter), and heal poisoned assignedAt values; send_result validates requestId and result; share_mission, coordinate, and send_result report missing grant stores accurately; outbound envelopes resolve canonical selfAgentId (via FRIENDS_AGENT_ID, controlContext.selfAgentId, or whoami DID/a2a-agent id) and refuse with no_self instead of emitting empty fromAgentId; OpenClaw wraps store throws as structured tool_failed results.",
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
