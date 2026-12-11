import { describe, expect, it } from "vitest"

import { createRustCore, DEFAULT_WASM_MODULE_PATH, loadRustCore, type RawRustCore } from "../rust-core"

function fakeRaw(calls: Array<[string, unknown[]]> = []): RawRustCore {
  const record = <T>(name: string, result: T) => (...args: unknown[]): T => {
    calls.push([name, args])
    return result
  }
  return {
    jcsString: record("jcsString", '{"a":1}'),
    ed25519PublicForSeed: record("ed25519PublicForSeed", new Uint8Array([1])),
    x25519PublicForSecret: record("x25519PublicForSecret", new Uint8Array([2])),
    signEnvelope: record("signEnvelope", '{"alg":"EdDSA"}'),
    verifyEnvelopeSignature: record("verifyEnvelopeSignature", true),
    sealEnvelope: record("sealEnvelope", '{"v":1,"sealed":{}}'),
    openSealedEnvelope: record("openSealedEnvelope", '{"ok":false,"error":"unseal_failed"}'),
    checkEnvelopeBinding: record("checkEnvelopeBinding", '{"ok":true,"bound":false}'),
    normalizeFriendRecord: record("normalizeFriendRecord", '{"id":"x"}'),
    isSafeRecordId: record("isSafeRecordId", true),
    isGrantEffective: record("isGrantEffective", false),
    isTrustLevel: record("isTrustLevel", true),
    isGrantableRoomScope: record("isGrantableRoomScope", true),
    isSealedRoomScope: record("isSealedRoomScope", false),
    isRoomGrantEffective: record("isRoomGrantEffective", true),
    evaluateRoomScopes: record(
      "evaluateRoomScopes",
      JSON.stringify({
        roomId: "r1",
        activeScopes: ["q1-pilot"],
        failClosed: false,
        reason: "scopes_active",
        unapprovedExternalParticipants: [],
        scopeDecisions: {},
        sealedInvariants: { privateMemorySealed: true, globalInternalSealed: true, mutatingToolsSealed: true },
      }),
    ),
  }
}

const bytes = (n: number) => new Uint8Array(n).fill(7)

describe("loadRustCore", () => {
  it("returns null when the wasm build is absent", () => {
    expect(loadRustCore({ require: () => { throw new Error("MODULE_NOT_FOUND") } })).toBeNull()
  })

  it("returns null for a null module or one missing exports", () => {
    expect(loadRustCore({ require: () => null })).toBeNull()
    const { jcsString: _omit, ...partial } = fakeRaw()
    expect(loadRustCore({ require: () => partial })).toBeNull()
  })

  it("loads the default path through the injected require, or the real one when none is given", () => {
    const seen: string[] = []
    expect(loadRustCore({ require: (id) => { seen.push(id); return fakeRaw() } })).not.toBeNull()
    expect(loadRustCore({ modulePath: "custom", require: (id) => { seen.push(id); return fakeRaw() } })).not.toBeNull()
    expect(seen).toEqual([DEFAULT_WASM_MODULE_PATH, "custom"])
    // Without a wasm build beside the package this is null; with one it is a core. Either way it never throws.
    const real = loadRustCore()
    expect(real === null || typeof real.jcsString === "function").toBe(true)
  })
})

describe("createRustCore", () => {
  it("passes JSON text and key bytes through and parses the results", () => {
    const calls: Array<[string, unknown[]]> = []
    const core = createRustCore(fakeRaw(calls), (n) => bytes(n))
    expect(core.jcsString({ a: 1 })).toBe('{"a":1}')
    expect(core.ed25519PublicForSeed(bytes(32))).toEqual(new Uint8Array([1]))
    expect(core.x25519PublicForSecret(bytes(32))).toEqual(new Uint8Array([2]))
    expect(core.signEnvelope({ envelope: { a: 1 }, seed: bytes(32), signerDid: "d", signerKeyId: "k" })).toEqual({ alg: "EdDSA" })
    expect(core.verifyEnvelopeSignature({ envelope: { a: 1 }, proof: "p", signerPublicKey: bytes(32) })).toBe(true)
    expect(core.openSealedEnvelope({ sealedEnvelope: { v: 1, sealed: { v: 1, ePk: "", n: "", ct: "" } }, recipientDid: "d", recipientX25519Secret: bytes(32), recipientX25519Public: bytes(32) })).toEqual({
      ok: false,
      error: "unseal_failed",
    })
    expect(core.isSafeRecordId("a")).toBe(true)
    expect(core.isGrantEffective({ id: "g" }, new Date(5))).toBe(false)
    expect(core.isGrantEffective({ id: "g" })).toBe(false)
    expect(core.normalizeFriendRecord({ id: "x" }, new Date(0))).toEqual({ id: "x" })
    expect(core.normalizeFriendRecord({ id: "x" })).toEqual({ id: "x" })
    expect(calls.find(([name]) => name === "signEnvelope")?.[1]).toEqual(['{"a":1}', bytes(32), "d", "k"])
    expect(calls.find(([name]) => name === "normalizeFriendRecord")?.[1]).toEqual(['{"id":"x"}', "1970-01-01T00:00:00.000Z"])
    expect(calls.find(([name]) => name === "isGrantEffective")?.[1]).toEqual(['{"id":"g"}', 5])
  })

  it("seals with a fresh message id, ephemeral secret and nonce from the injected randomness", () => {
    const calls: Array<[string, unknown[]]> = []
    const draws: number[] = []
    const core = createRustCore(fakeRaw(calls), (n) => {
      draws.push(n)
      return bytes(n)
    })
    core.sealEnvelope({ envelope: { a: 1 }, friendsKind: "message", from: { did: "d", keyId: "k", ed25519Seed: bytes(32) }, recipientDid: "r", recipientX25519Public: bytes(32) })
    expect(draws).toEqual([16, 32, 24])
    const args = calls[0]![1]
    expect(args[7]).toBe(Buffer.alloc(16, 7).toString("base64url"))
    expect(args[8]).toEqual(bytes(32))
    expect(args[9]).toEqual(bytes(24))
  })

  it("seals with node:crypto randomness by default", () => {
    const calls: Array<[string, unknown[]]> = []
    createRustCore(fakeRaw(calls)).sealEnvelope({ envelope: {}, friendsKind: "coordination", from: { did: "d", keyId: "k", ed25519Seed: bytes(32) }, recipientDid: "r", recipientX25519Public: bytes(32) })
    expect(String(calls[0]![1][7])).toMatch(/^[A-Za-z0-9_-]{22}$/)
  })

  it("feeds the replay ledger's answer into the binding check", () => {
    const calls: Array<[string, unknown[]]> = []
    const core = createRustCore(fakeRaw(calls), bytes)
    const opened = (binding: unknown) =>
      ({ ok: true, envelope: { binding }, fromAgentId: "a", signerDid: "a", signerKeyId: "k", friendsKind: "message" }) as const
    const seenKey = "mid:a:AAAAAAAAAAAAAAAAAAAAAA"
    const ledger = (seen: boolean) => ({ isSeen: (key: string) => seen && key === seenKey })

    expect(core.checkEnvelopeBinding(opened({ id: "AAAAAAAAAAAAAAAAAAAAAA" }), { recipientDid: "b", seen: ledger(true), now: new Date(9), maxAgeMs: 5 })).toEqual({ ok: true, bound: false })
    core.checkEnvelopeBinding(opened({ id: "AAAAAAAAAAAAAAAAAAAAAA" }), { recipientDid: "b", seen: ledger(false), now: 11 })
    core.checkEnvelopeBinding(opened(undefined), { recipientDid: "b", seen: ledger(true), now: 12 })
    core.checkEnvelopeBinding(opened({ id: 5 }), { recipientDid: "b", seen: ledger(true), now: 13 })

    const [first, second, third, fourth] = calls.map(([, args]) => args)
    expect(first![2]).toBe(JSON.stringify([seenKey]))
    expect(first![3]).toBe(9)
    expect(first![4]).toBe('{"maxAgeMs":5}')
    expect(second![2]).toBe("[]")
    expect(second![3]).toBe(11)
    expect(third![2]).toBe("[]")
    expect(fourth![2]).toBe("[]")
  })

  it("accepts only strings as trust levels and room scopes, and forwards room grant checks", () => {
    const calls: Array<[string, unknown[]]> = []
    const core = createRustCore(fakeRaw(calls), bytes)
    expect(core.isTrustLevel("family")).toBe(true)
    expect(core.isTrustLevel(3)).toBe(false)
    expect(core.isGrantableRoomScope("q1-pilot")).toBe(true)
    expect(core.isGrantableRoomScope(3)).toBe(false)
    expect(core.isSealedRoomScope("private_1on1")).toBe(false)
    expect(core.isSealedRoomScope(null)).toBe(false)
    expect(core.isRoomGrantEffective({ id: "rg" }, new Date(10))).toBe(true)
    expect(core.isRoomGrantEffective({ id: "rg" })).toBe(true)
    expect(core.evaluateRoomScopes({ roomId: "r1", grants: [], nowMs: 10 }).activeScopes).toEqual(["q1-pilot"])
  })
})
