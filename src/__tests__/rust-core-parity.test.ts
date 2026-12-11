// Replays the golden vectors through the real WebAssembly build of the Rust core. The wasm build is
// optional locally (`npm run build:wasm`); CI sets REQUIRE_RUST_CORE=1 so it can never be skipped there.
import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"

import { loadRustCore } from "../rust-core"
import { FriendResolver } from "../resolver"
import { setFriendTrust } from "../trust-mutation"
import type { FriendRecord } from "../types"
import { StaleRecordError, type FriendStore } from "../store"

/* eslint-disable @typescript-eslint/no-explicit-any */
const load = (name: string): any => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "fixtures", "golden", name), "utf8"))
const core = loadRustCore({ modulePath: path.join(__dirname, "..", "..", "wasm", "ouro_friends_wasm.js") })
const required = process.env.REQUIRE_RUST_CORE === "1"
const hex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"))

describe.skipIf(core === null && !required)("rust core (wasm) parity with the golden vectors", () => {
  const rust = core!
  const a2a = load("a2a.json")
  const friends = load("friends.json")
  const grants = load("grants.json")
  const roomGrants = load("room-grants.json")
  const { alice, bob } = a2a.parties

  it("is built when required", () => {
    expect(core).not.toBeNull()
  })

  it("derives keys and canonicalizes JSON identically", () => {
    for (const p of [alice, bob]) {
      expect(Buffer.from(rust.ed25519PublicForSeed(hex(p.ed25519Seed))).toString("hex")).toBe(p.ed25519Public)
      expect(Buffer.from(rust.x25519PublicForSecret(hex(p.x25519Secret))).toString("hex")).toBe(p.x25519Public)
    }
    for (const { value, canonical } of a2a.jcs) expect(rust.jcsString(value)).toBe(canonical)
  })

  it("produces the TypeScript signature and verifies it", () => {
    const { envelope, proof, tampered } = a2a.signed
    expect(rust.signEnvelope({ envelope, seed: hex(alice.ed25519Seed), signerDid: alice.did, signerKeyId: alice.keyId })).toEqual(proof)
    const pub = hex(alice.ed25519Public)
    expect(rust.verifyEnvelopeSignature({ envelope, proof, signerPublicKey: pub })).toBe(true)
    expect(rust.verifyEnvelopeSignature({ envelope, proof: a2a.signed.proofString, signerPublicKey: pub })).toBe(true)
    expect(rust.verifyEnvelopeSignature({ envelope: tampered.envelope, proof, signerPublicKey: pub })).toBe(false)
    expect(rust.verifyEnvelopeSignature({ envelope, proof, signerPublicKey: hex(bob.ed25519Public) })).toBe(false)
  })

  const open = (sealedEnvelope: any, recipientDid = bob.did, party = bob) =>
    rust.openSealedEnvelope({ sealedEnvelope, recipientDid, recipientX25519Secret: hex(party.x25519Secret), recipientX25519Public: hex(party.x25519Public) })

  it("opens what the TypeScript implementation sealed, and rejects the negatives", () => {
    for (const vector of a2a.sealed) expect(open(vector.sealed)).toEqual(vector.opened)
    const { retargeted, tampered, wrongKey } = a2a.negative
    expect(open(retargeted.sealed, retargeted.recipientDid)).toEqual({ ok: false, error: retargeted.error })
    expect(open(tampered.sealed)).toEqual({ ok: false, error: tampered.error })
    expect(open(wrongKey.sealed, bob.did, alice)).toEqual({ ok: false, error: wrongKey.error })
  })

  it("seals envelopes that open back to the signed original", () => {
    const { envelope } = a2a.signed
    const sealed = rust.sealEnvelope({
      envelope,
      friendsKind: "message",
      from: { did: alice.did, keyId: alice.keyId, ed25519Seed: hex(alice.ed25519Seed) },
      recipientDid: bob.did,
      recipientX25519Public: hex(bob.x25519Public),
    })
    const opened = open(sealed)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.fromAgentId).toBe(alice.did)
    const { proof, ...body } = opened.envelope as Record<string, any>
    expect(rust.verifyEnvelopeSignature({ envelope: body, proof, signerPublicKey: hex(alice.ed25519Public) })).toBe(true)
    expect(rust.checkEnvelopeBinding(opened, { recipientDid: bob.did, seen: { isSeen: () => false }, now: Date.parse(envelope.issuedAt) + 1000 })).toMatchObject({ ok: true, bound: true })
  })

  it("makes the same binding and replay decisions", () => {
    for (const s of a2a.binding) {
      const seen = { isSeen: (key: string) => s.seenKeys.includes(key) }
      expect({ d: s.description, r: rust.checkEnvelopeBinding(s.opened, { recipientDid: s.recipientDid, seen, now: s.now, ...s.options }) }).toEqual({ d: s.description, r: s.result })
    }
  })

  it("normalizes records to the same bytes the TypeScript store reads", () => {
    for (const { description, raw, expected } of friends.normalization) {
      expect({ description, record: rust.normalizeFriendRecord(raw, new Date(friends.now)) }).toEqual({ description, record: expected })
    }
    expect(rust.normalizeFriendRecord({ name: "no id" })).toBeNull()
  })

  it("applies the same id allowlist, trust enum and grant expiry rules", () => {
    for (const { id, safe } of friends.safeIds) expect(rust.isSafeRecordId(id)).toBe(safe)
    for (const level of ["family", "friend", "acquaintance", "stranger"]) expect(rust.isTrustLevel(level)).toBe(true)
    for (const level of ["root", "", "Family", 1, null]) expect(rust.isTrustLevel(level)).toBe(false)
    for (const { description, grant, nowMs, effective } of grants.effective) {
      expect({ description, effective: rust.isGrantEffective(grant, new Date(nowMs)) }).toEqual({ description, effective })
    }
  })

  it("evaluates scoped room grants identically via WASM", () => {
    for (const { scope, grantable, sealed } of roomGrants.scopes) {
      expect({ scope, grantable: rust.isGrantableRoomScope(scope), sealed: rust.isSealedRoomScope(scope) }).toEqual({
        scope,
        grantable,
        sealed,
      })
    }
    for (const { description, grant, nowMs, effective } of roomGrants.effective) {
      expect({ description, effective: rust.isRoomGrantEffective(grant, new Date(nowMs)) }).toEqual({
        description,
        effective,
      })
    }
    for (const { description, input, expected } of roomGrants.evaluations) {
      expect({ description, result: rust.evaluateRoomScopes(input) }).toEqual({
        description,
        result: expected,
      })
    }
  })
})

describe("custom FriendStore implementations keep working beside the Rust core", () => {
  it("drives the resolver and trust mutation over an in-memory store", async () => {
    const records = new Map<string, FriendRecord>()
    const store: FriendStore = {
      get: async (id) => records.get(id) ?? null,
      put: async (id, record, options) => {
        const current = records.get(id)
        if (options?.expectedGeneration !== undefined && current?.recordGeneration !== options.expectedGeneration) {
          throw new StaleRecordError(id)
        }
        records.set(id, { ...record, recordGeneration: (current?.recordGeneration ?? -1) + 1 })
      },
      delete: async (id) => {
        records.delete(id)
      },
      findByExternalId: async (provider, externalId) =>
        [...records.values()].find((r) => r.externalIds.some((e) => e.provider === provider && e.externalId === externalId)) ?? null,
      hasAnyFriends: async () => records.size > 0,
    }
    const first = await new FriendResolver(store, { provider: "local", externalId: "custom", displayName: "Custom", channel: "cli" }).resolve()
    expect(first.friend.trustLevel).toBe("family")
    const second = await new FriendResolver(store, { provider: "local", externalId: "other", displayName: "Other", channel: "cli" }).resolve()
    expect(second.friend.trustLevel).toBe("stranger")
    const outcome = await setFriendTrust(store, second.friend.id, "friend")
    expect(outcome.status).toBe("updated")
    expect((await store.get(second.friend.id))?.trustLevel).toBe("friend")
  })
})
