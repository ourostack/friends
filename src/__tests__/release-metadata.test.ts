import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.79"
const expectedChanges = [
  "perceive's text no longer grows with every norm and promise. It shows the four norms that matter most now (those that come round within a day, then the strongest that are strong or were said outright) and up to eight promises due within a day or overdue, each with when it is due, and counts the rest in one line each with the impressions call that lists them. norms and promises in the result still hold every one.",
  "perceive's text says \"where they are isn't known; ask\" only when the talk is physical; before, a 1:1 about anything could carry that line for people related to someone in it.",
  "A limit someone set for a room always shows in perceive; before, four stronger impressions of the room could push it out.",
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
