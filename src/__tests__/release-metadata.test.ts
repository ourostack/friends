import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.67"
const expectedChanges = [
  "In a group, perceive can show the complete current roster, including members who have not spoken, without changing trust (#1087). A message heard before its sender was known still counts once the roster identifies them.",
  "Harnesses: call upsert_group with replaceMembers true and the complete participants list before perceive and whenever membership changes. A LivingStore must retain the room roster; update all copies together. Needs Ouro 2.0.12 or later.",
  "Everything someone has said about one topic can be asked for together (#1079): impressions takes topic, such as email, and each answer says whether it holds always, for now, as a guess, later or in the past, and names the other topics. Pass person and room together to get what someone likes and how the room does things.",
  "correct takes a topic, and reflection gives one to what people like and how rooms work. A remark meant for one time (\"skip the greeting this time\") holds until midnight where they are, never ends what they said they always want, and correct's reply names the same last day impressions does.",
  "What one person likes is no longer saved from someone else's words, unless those words name that person, and someone else's words never change when what they said outright ends.",
  "For harnesses: impressions on disk gain an optional topic. Ones without it read as before, and older versions ignore it. Needs Ouro 2.0.10 or later, which engines says.",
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
