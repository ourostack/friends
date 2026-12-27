import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.59"
const expectedChanges = [
  "Two copies of one agent can share rooms, impressions, rhythms and the dream rhythm through git without a conflict (#994). Each record is one line of a .jsonl file, friends adds a .gitattributes to the friends directory that has git keep both sides' lines, and the next read joins them. What each copy heard or came to think is kept, and what either forgot stays forgotten. When both reworded one limit, both wordings stay.",
  "Observation ids can't be given to two different messages any more, and a message with a messageId gets the same id on every copy. A room's observations are in the order they happened. RoomLog no longer has seq or updatedAt, and PersonRhythm's updatedAt is optional.",
  "Files from older versions move over the first time they are read. Update every copy of an agent: an older version can't read the new files, and one that changes an old file after another copy moved it gives one last conflict, which settles once it is updated. Friend records can still conflict (#994).",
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
