import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.66"
const expectedChanges = [
  "A harness can say what the agent had read when it wrote or rested (#1081): observe takes read, a list of message ids, on the agent's own message or rest. That settles those messages alone, whatever order friends is told in. Before, a harness that told friends of a turn again after a restart could leave an answered message owed, or an unread one looking answered.",
  "For harnesses: list what the agent read since its last message or rest. Lists add up, also when a message is told again and when two copies merge, and a message no list names stays owed. Send one every time: a message or rest without read still settles everything before it, as does any for messages without a messageId. Needs Ouro 2.0.9 or later, and a LivingStore of your own has to keep read.",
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
