import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.42"
const expectedChanges = [
  "Who is where, and who they are to each other (#937, amended). correct takes kind whereabouts (where someone is, with from/until for a trip; a home base with no until), relation (who a person is to another, with), and limit (a limit someone set, kept in their exact words and span, and only ever shown as that quote). Family and friends may tell the agent about other people, recorded as said by them. observe turns a Find My share in a message into where the sender is, kept to about a kilometre and fading over a day. perceive adds 'Who is where now' in a 1:1, and in a group when the talk turns physical or names someone, with a line for everyone around the room (people one relation away included, unknowns as 'isn't known; ask') and every limit quoted; something one person said about another shows only where one of them is present. reflect may propose these kinds, from the person or someone trusted, and a limit only as a whole sentence someone said; it can't merge or contradict a limit. The set_preference door and setRelationshipPreference/removeRelationshipPreference are removed: a stated preference is correct with kind preference, and preferences already on a record still show as stated lines.",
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
