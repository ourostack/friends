import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.73"
const expectedChanges = [
  "What the agent said it would do is kept as its own promise, with when it's due and how often it repeats: perceive shows it on a line of its own as \"You promised\", keep_up says so too, it doesn't fade before it's due, and doing one that repeats moves it to its next date (#1098).",
  "Something that comes round again, such as a class every other Thursday, shows its next date, and a follow-up or an event moved to an earlier day keeps the new day, and a day already done doesn't come back; days are counted in the time zone of the people in the room when the room states none (#1098).",
  "Follow-ups made by reflection are plans, not words attributed to the person, including the ones saved by earlier versions; forgetting explains that other people's messages can remain, and room counts say when membership is unknown (#1098).",
  "Saved impressions no longer claim to be private to the agent, concerns read separately, and day-only limits and places end at midnight in the person's time zone (#1098).",
  "A limit whose words don't say what it's about names its topic, impressions give the day something was last said instead of the day a reflection confirmed it, and several messages sent in a row count as one wait in the usual reply time (#1098). Needs Ouro 2.0.30 or later.",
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
