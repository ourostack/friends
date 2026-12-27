import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.58"
const expectedChanges = [
  "Reflection writes follow-ups that keep to the limits people set (#1052). Every brief now has every limit that holds, last, with who set it and until when; before, \"keep my plans to yourself\" didn't say whose plans, and a quick pass left out limits about anyone who hadn't spoken or been named. When a limit allows part of a follow-up, only that part is written, and a promise a limit rules out isn't kept.",
  "keep_up shows the limits beside each follow-up and each person who has gone quiet, including limits about people linked to the room who haven't spoken, with who set them and which are a secret from the person they are about. A follow-up a limit doesn't allow can be closed without calling it done: observe takes ruled_out with impressionId and limitId, and reflect's proposals take rule_out. Later briefs list it, and it isn't written again while that limit holds.",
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
