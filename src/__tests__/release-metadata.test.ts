import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const expectedVersion = "0.1.0-alpha.35"
const expectedChanges = [
  "Add the canonical Rust core (crates/ouro-friends: data model, FileFriendStore with atomic writes and compare-and-set, FileGrantStore, FriendResolver, JCS Ed25519 signing and X25519 sealed A2A envelopes), cross-language golden vectors in fixtures/golden replayed by both cargo test and vitest, and an optional WebAssembly binding with a typed TypeScript bridge (loadRustCore, exported from @ouro.bot/friends/a2a-client). Nothing native is published: the bridge returns null when the wasm build is absent, and the TypeScript implementation, custom FriendStore implementations, subpaths and the friends-mcp binary are unchanged.",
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
