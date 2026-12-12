import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.37"
const expectedChanges = [
  "Add live voice and Teams meeting readiness primitives (resolveSpeaker / resolve_speaker and evaluateMeetingTransition / evaluate_meeting_transition with buildMeetingCapabilityEnvelope), failing closed to stranger for unknown, unverified, voiceprint-only, cross-tenant, revoked, or peer-agent speakers, emitting ceiling_dropped and requires_voice_session_reset on lower-trust or external joins, gating re-elevation on roster_verified, updating openclaw.plugin.json and Ouro AX cards to 36 tools, and adding a runnable real MCP + WebSocket end-to-end validation harness (npm run example:live-meeting-voice).",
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
