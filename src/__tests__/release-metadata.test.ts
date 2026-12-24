import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.54"
const expectedChanges = [
  "A limit one person sets about another (\"don't tell Pia, it's a surprise\") is saved about the person it is to be kept from or to, so perceive shows it in their chats. Reflection's brief now lists the ids of people who are only named, by first name too, and a limit is no longer refused for a curly apostrophe or for being quoted with the sentence beside it (#1015). A limit already saved about whoever said it stays there, and a later pass can add it about the right person while the message is still in the room's log.",
  "That person can't read, replace or forget the limit by asking. While it holds, they see only what they said themselves and what was learned in rooms they spoke in, impressions says how many were left out, and forget and correct leave the limit in place and say so. Whoever set it can now read what they said, besides changing and lifting it (#1013).",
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
