import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.76"
const expectedChanges = [
  "On Windows, saving, changing or deleting a friend works: every save failed there with EPERM, because Windows refuses to flush a folder through a handle opened only for reading (ourostack/ouroboros#5358). The folder is now flushed through a handle opened for writing, so Windows keeps the same flush as macOS and Linux. Linking an account to a friend works there too: it was refused because Windows has no private file mode.",
  "A save of a friend, a grant or a mission that fails says why it failed. When its clean-up failed as well, the clean-up's error took its place.",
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
