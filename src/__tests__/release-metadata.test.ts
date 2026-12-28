import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.68"
const expectedChanges = [
  "In a group, perceive can show the complete current roster, including members who have not spoken. The roster creates no friend records and changes no trust (#1087).",
  "Messages from before a roster arrived stay under the handle that sent them, and a handle found on two records shows that person as a stranger instead of failing the room. findByExternalId throws AmbiguousIdentityError for such a handle, exported beside StaleRecordError.",
  "Harnesses: call upsert_group with replaceMembers true and the complete participants list before perceive and whenever membership changes. A LivingStore must retain the room roster; update all copies together. Needs Ouro 2.0.12 or later.",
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
