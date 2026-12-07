import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.34"
const expectedChanges = [
  "Close the remaining audit findings: an unreadable store now fails closed instead of reading as empty (no stranger is promoted to family on a permission or I/O error, and an unsaved first-contact record is never returned); FileFriendStore.put takes expectedGeneration and refuses stale writes with StaleRecordError, with retryOnStale applied to every read-modify-write helper so token accounting cannot undo a trust downgrade; FileGrantStore writes atomically; the MCP server attributes tool calls to agent:stdio, verifies import_* envelopes against the signer's did:key (the fromAgentId and trustOfSource arguments are removed), and links connect_to peers at stranger unless the owner confirms family; README documents delegation, the threat model and the corrected tool count.",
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
