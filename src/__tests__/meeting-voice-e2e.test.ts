import { describe, expect, it } from "vitest"

import { runLiveMeetingVoiceE2e } from "../../examples/live-meeting-voice-e2e"

describe("live voice & Teams meeting E2E validation (real MCP process + real WebSocket)", () => {
  it("enforces speaker trust, voiceprint rejection, mid-call WS KV flush, and verified re-elevation", async () => {
    const report = await runLiveMeetingVoiceE2e()
    expect(report.mcpToolsCount).toBe(39)
    expect(report.speakerResolveLatencyMs).toBeLessThan(300)
    expect(report.session1Id).toBe("ws-session-1")
    expect(report.session2Id).toBe("ws-session-2")
    expect(report.session3Id).toBe("ws-session-3")
    expect(report.session1KvFlushed).toBe(true)
    expect(report.session2KvCacheSize).toBe(0)
    expect(report.guestJoinCeilingDropped).toBe(true)
    expect(report.guestJoinRequiresReset).toBe(true)
    expect(report.unverifiedReElevationBlocked).toBe(true)
    expect(report.verifiedReElevationConfirmed).toBe(true)
  }, 15_000)
})
