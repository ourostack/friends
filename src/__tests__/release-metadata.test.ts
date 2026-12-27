import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.59"
const expectedChanges = [
  "Reflection ends what rested on something temporary once someone says it is over (#1059). One \"we're back to normal\" now ends every norm that came out of a pause, in the quick pass too, and they are no longer shown. What would hold anyway stays, and so does what rests on another part that goes on. Something said outright ends only when whoever said it says it is over.",
  "Briefs show the words each impression came from and when they were said, and list what a quick pass ended until the next deep pass, which can then end what it missed. Words from a room the pass isn't reading are left out. reflect's proposals take end, with impressions and evidence, and its result counts ended. An impression keeps the first words it came from however often it is confirmed, and a merge keeps who said it.",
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
