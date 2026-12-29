import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.75"
const expectedChanges = [
  "Two copies can merge edits to the same friend through Git (#1056). Both keep notes, linked identities and outcomes. Removals stick, conflicting trust choices take the lower level, and a shared usageId counts a turn once.",
  "Shared writing is off by default. It requires Ouro v2.0.44 or later. Keep v1 and incompatible writers off the bundle, and coordinate the upgrade and rollback on every copy. Ordinary stores keep writing one JSON object and refuse to overwrite shared records.",
  "Even in ordinary stores, a lookup can now throw UnresolvedIdentityError if a conflicted record might match or an external identity belongs to more than one friend. Resolve the conflict before retrying.",
  "Friend records keep the history of retired peer addresses across edits and merges. A retired address is not a sender identity. If two copies disagree about its successor, the record needs repair.",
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
