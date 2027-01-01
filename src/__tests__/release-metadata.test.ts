import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))

describe("release metadata", () => {
  it("keeps the package, lockfile and nonempty release entry in sync", () => {
    const packageJson = JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as { version: string }
    const packageLock = JSON.parse(readFileSync(`${root}/package-lock.json`, "utf8")) as {
      version: string
      packages: Record<string, { version?: string }>
    }
    const changelog = JSON.parse(readFileSync(`${root}/changelog.json`, "utf8")) as {
      versions: Array<{ version: string; changes: string[] }>
    }

    expect(packageLock.version).toBe(packageJson.version)
    expect(packageLock.packages[""].version).toBe(packageJson.version)
    expect(changelog.versions[0].version).toBe(packageJson.version)
    expect(changelog.versions[0].changes).toEqual(expect.any(Array))
    expect(changelog.versions[0].changes.length).toBeGreaterThan(0)
    expect(changelog.versions[0].changes.every((change) => typeof change === "string" && change.trim() !== "")).toBe(true)
  })
})
