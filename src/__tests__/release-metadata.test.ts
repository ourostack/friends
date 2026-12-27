import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.62"
const expectedChanges = [
  "A message friends is told of late, with the time it was really sent, is owed until the agent writes or rests after being told of it (#1066). Before, one sent before the agent's last message looked answered. A reply that names a message answers it, whenever it was sent.",
  "Reflection reads everything it is told of late, the agent's own messages too, however far back they were sent. An observation told out of order has told, its place in the order friends was told; read, briefed, briefedUntil and lastReflectedAt follow that order. A full room lets go of what it was told first.",
  "For harnesses: pass at, the time a message was really sent, for every message, also one the agent read after it had written, and list events in the order the agent read them. Don't replay further back than the last 500 events in a room, or what it has let go of waits for reflection again. Never let an older friends write to the same folder: it can miss a message. A LivingStore of your own has to keep told.",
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
