import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.60"
const expectedChanges = [
  "Two copies of one agent can share rooms, impressions, rhythms and the dream rhythm through git without a conflict (#994). Each record is one line of a .jsonl file, friends adds a .gitattributes to the friends directory that has git keep both sides' lines, and the next read joins them. What each copy heard or came to think is kept, and what either forgot stays forgotten: that covers what the other copy had heard before someone asked you to forget everything. When both changed what one impression says, both versions stay, one under a new id. An impression that a dream let go stays if the other copy has confirmed or changed it since. What both copies learn from one message is one impression, so a limit lifted on one is lifted on both. What someone said was over on one copy is over on both, unless they said it again since.",
  "Every copy that shares a bundle has to update together: an older version can't read the new files, and would start new ones. Sync all copies first, then update them and restart friends on each. Files from older versions move over the first time friends hears something or reads them. Ouro reads the new files from the release with ouroboros#3863. Friend records can still conflict (#1056).",
  "For harnesses: RoomLog no longer has seq or updatedAt. A room's observations are in the order they happened, their ids are no longer plain numbers, and each says which copy heard it (by). An impression notes when it was last said (saidAt) and when someone said it was over (over). LivingStore's updateImpressions can be told \"let go\", and a store that several copies share can add noteForgotten. forget takes now. A harness that sets a zone in _rhythms/<friendId>.json has to move updatedAt to the time it did, or friends puts back the one it knows.",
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
