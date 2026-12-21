import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.38"
const expectedChanges = [
  "Reflection, at two speeds (#940). reflect with a room is the quick pass after a conversation goes quiet: a cheap model reads the room's new observations and proposes impressions with evidence. reflect with no room is dreaming: a stronger model merges duplicates, contradicts what newer observations disprove and adds follow-ups, and faded impressions are let go. friends owns no model: it uses a think callback, or MCP sampling when the client offers it (quick asks for cheap and fast, deep for capable), and otherwise hands the brief back so the agent can think it through and return proposals. Every proposal is checked against the record (known subject, real evidence, said outright only when the person said it), and trust is never touched. reflect {every} sets how often to dream (6h, 1d, 90m, off).",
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
