import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.37"
const expectedChanges = [
  "Friends is now about making and keeping friends (#937, #938, #939). Rooms are first-class: observe records what happens in a group or 1:1 (messages, reactions, the agent's silences, follow-ups done) without a model, and perceive serves the social picture before a turn: who's here, whose turn it is, how the agent's messages landed, the room's norms, each member's local time and whether they are likely awake or asleep, and the agent's impressions of them, strong ones prominent and weak ones faint. Impressions live like memories: stated ones start strong and fade slowly, inferred ones start tentative and fade fast, confirmation strengthens them and contradiction fades them. impressions answers what do you think of me with the why, correct takes someone's word (including their time zone and quiet hours), forget drops an impression or everything about a person or room, and keep_up lists people who have drifted and follow-ups due. Each person's time zone and daily rhythm are learned from when they write and kept in _rhythms/<friendId>.json. Learning never changes trust. resolve_room is replaced by perceive.",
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
