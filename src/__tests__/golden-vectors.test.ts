// Replays fixtures/golden/*.json — the same vectors `cargo test` replays against the Rust core —
// against the TypeScript implementation. If either language drifts, one of the two suites fails.
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import {
  checkEnvelopeBinding,
  jcsString,
  openSealedEnvelope,
  serializeProof,
  signEnvelope,
  verifyEnvelopeSignature,
} from "../a2a-client"
import { openSealed } from "../a2a-client/seal"
import { FileFriendStore } from "../store-file"
import { isGrantEffective } from "../grants"
import { FileGrantStore } from "../grant-store-file"
import {
  evaluateRoomScopesPure,
  isGrantableRoomScope,
  isRoomGrantEffective,
  isSealedRoomScope,
} from "../room-grants"
import { setFriendTrust } from "../trust-mutation"
import { StaleRecordError } from "../store"
import { isSafeRecordId } from "../util/safe-id"
import { readySodium } from "./_sodium"

/* eslint-disable @typescript-eslint/no-explicit-any */
const load = (name: string): any => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "fixtures", "golden", name), "utf8"))
const a2a = load("a2a.json")
const friends = load("friends.json")
const grants = load("grants.json")
const roomGrants = load("room-grants.json")

const tmpDirs: string[] = []
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "golden-vectors-"))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

let sodium: Awaited<ReturnType<typeof readySodium>>
beforeAll(async () => {
  sodium = await readySodium()
})

const hex = (text: string) => sodium.from_hex(text)

describe("golden vectors: a2a", () => {
  it("derives the published public keys from the seeds and secrets", () => {
    for (const party of Object.values<any>(a2a.parties)) {
      const kp = sodium.crypto_sign_seed_keypair(hex(party.ed25519Seed))
      expect(sodium.to_hex(kp.publicKey)).toBe(party.ed25519Public)
      expect(sodium.to_hex(sodium.crypto_scalarmult_base(hex(party.x25519Secret)))).toBe(party.x25519Public)
    }
  })

  it("canonicalizes JSON exactly as published", () => {
    for (const { value, canonical } of a2a.jcs) expect(jcsString(value)).toBe(canonical)
  })

  it("signs bit-identically and rejects tampering and the wrong signer", () => {
    const { alice, bob } = a2a.parties
    const { envelope, proof, proofString, tampered } = a2a.signed
    const kp = sodium.crypto_sign_seed_keypair(hex(alice.ed25519Seed))
    expect(signEnvelope({ sodium, envelope, signerEd25519Priv: kp.privateKey, signerDid: alice.did, signerKeyId: alice.keyId })).toEqual(proof)
    expect(serializeProof(proof)).toBe(proofString)
    expect(verifyEnvelopeSignature({ sodium, envelope, proof, signerEd25519Pub: hex(alice.ed25519Public) })).toBe(true)
    expect(verifyEnvelopeSignature({ sodium, envelope: tampered.envelope, proof, signerEd25519Pub: hex(alice.ed25519Public) })).toBe(false)
    expect(verifyEnvelopeSignature({ sodium, envelope, proof, signerEd25519Pub: hex(bob.ed25519Public) })).toBe(false)
  })

  const recipient = () => {
    const { bob } = a2a.parties
    return { did: bob.did as string, secret: hex(bob.x25519Secret), pub: hex(bob.x25519Public) }
  }

  it("opens the sealed envelopes and verifies their embedded signatures", () => {
    const { did, secret, pub } = recipient()
    for (const vector of a2a.sealed) {
      const opened = openSealedEnvelope({ sodium, sealedEnvelope: vector.sealed, recipientDid: did, recipientIdentity: { x25519Priv: secret, x25519Pub: pub } })
      expect(opened).toEqual(vector.opened)
    }
  })

  it("rejects retargeted, tampered and wrong-key envelopes", () => {
    const { did, secret, pub } = recipient()
    const { retargeted, tampered, wrongKey } = a2a.negative
    const open = (sealed: unknown, recipientDid: string, x25519Priv: Uint8Array, x25519Pub: Uint8Array) =>
      openSealedEnvelope({ sodium, sealedEnvelope: sealed as never, recipientDid, recipientIdentity: { x25519Priv, x25519Pub } })
    expect(open(retargeted.sealed, retargeted.recipientDid, secret, pub)).toEqual({ ok: false, error: retargeted.error })
    expect(open(tampered.sealed, did, secret, pub)).toEqual({ ok: false, error: tampered.error })
    const alice = a2a.parties.alice
    expect(open(wrongKey.sealed, did, hex(alice.x25519Secret), hex(alice.x25519Public))).toEqual({ ok: false, error: wrongKey.error })
  })

  it("opens the deterministic seal to its plaintext", () => {
    const { did, secret, pub } = recipient()
    const { blob, plaintext } = a2a.deterministicSeal
    const opened = openSealed({ sodium, blob, recipientDid: did, recipientX25519Priv: secret, recipientX25519Pub: pub })
    expect(new TextDecoder().decode(opened)).toBe(plaintext)
  })

  it("makes the published binding and replay decisions", () => {
    for (const scenario of a2a.binding) {
      const seen = { isSeen: (key: string) => scenario.seenKeys.includes(key), markSeen: () => undefined }
      const result = checkEnvelopeBinding(scenario.opened, { recipientDid: scenario.recipientDid, seen, now: scenario.now, ...scenario.options })
      expect({ description: scenario.description, result }).toEqual({ description: scenario.description, result: scenario.result })
    }
  })
})

describe("golden vectors: friends", () => {
  it("normalizes records exactly as published", async () => {
    for (const { description, raw, expected } of friends.normalization) {
      const dir = tmp()
      fs.writeFileSync(path.join(dir, `${raw.id}.json`), JSON.stringify(raw))
      const record = await new FileFriendStore(dir).get(raw.id)
      expect({ description, record }).toEqual({ description, record: expected })
    }
  })

  it("applies the published trust transitions", async () => {
    for (const { to, raw, outcome } of friends.trustTransitions) {
      const store = new FileFriendStore(tmp())
      await store.put("transition", raw)
      const result = await setFriendTrust(store, "transition", to)
      const after = (await store.get("transition"))!
      expect({
        status: result.status,
        ok: result.ok,
        trustLevel: after.trustLevel,
        role: after.role,
        hasDelegationGrant: after.delegationGrant !== undefined,
        recordGeneration: after.recordGeneration,
      }).toEqual(outcome)
    }
    const missing = await setFriendTrust(new FileFriendStore(tmp()), "absent", "friend")
    expect({ status: missing.status, ok: missing.ok }).toEqual(friends.missingTrustTarget)
  })

  it("applies the safe-id allowlist", () => {
    for (const { id, safe } of friends.safeIds) expect(isSafeRecordId(id)).toBe(safe)
  })

  it("rejects path traversal without writing outside the store", async () => {
    const dir = tmp()
    const store = new FileFriendStore(path.join(dir, "friends"))
    for (const { id, rejected } of friends.pathTraversal.outcomes) {
      let threw = false
      try {
        await store.put(id, { ...JSON.parse(JSON.stringify(friends.normalization[1].raw)), id })
      } catch {
        threw = true
      }
      expect(threw).toBe(rejected)
    }
    expect(fs.existsSync(path.join(dir, "escape.json"))).toBe(friends.pathTraversal.escapedFileExists)
  })

  it("enforces the published compare-and-set sequence", async () => {
    const store = new FileFriendStore(tmp())
    const base = friends.normalization[1].raw
    for (const step of friends.cas) {
      let status = "saved"
      try {
        await store.put(step.id, { ...base, id: step.id, name: step.label }, step.expectedGeneration === null ? {} : { expectedGeneration: step.expectedGeneration })
      } catch (error) {
        status = error instanceof StaleRecordError ? "stale" : "error"
      }
      const after = await store.get(step.id)
      expect({ label: step.label, status, generation: after ? after.recordGeneration : null }).toEqual({
        label: step.label,
        status: step.status,
        generation: step.generation,
      })
    }
  })
})

describe("golden vectors: grants", () => {
  it("decides effectiveness as published", () => {
    for (const { description, grant, nowMs, effective } of grants.effective) {
      expect({ description, effective: isGrantEffective(grant, new Date(nowMs)) }).toEqual({ description, effective })
    }
  })

  it("reads grant files as published", async () => {
    for (const { name, id, raw, expected } of grants.files) {
      const dir = tmp()
      fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(raw))
      const grant = await new FileGrantStore(dir).get(id)
      expect({ name, grant: grant ?? null }).toEqual({ name, grant: expected ?? null })
    }
  })
})

describe("golden vectors: room-grants", () => {
  it("validates grantable and sealed room scopes as published", () => {
    for (const { scope, grantable, sealed } of roomGrants.scopes) {
      expect({ scope, grantable: isGrantableRoomScope(scope), sealed: isSealedRoomScope(scope) }).toEqual({
        scope,
        grantable,
        sealed,
      })
    }
  })

  it("decides room grant effectiveness as published", () => {
    for (const { description, grant, nowMs, effective } of roomGrants.effective) {
      expect({ description, effective: isRoomGrantEffective(grant, new Date(nowMs)) }).toEqual({
        description,
        effective,
      })
    }
  })

  it("evaluates scoped room grants identically to the Rust core", () => {
    for (const { description, input, expected } of roomGrants.evaluations) {
      expect({ description, result: evaluateRoomScopesPure(input) }).toEqual({
        description,
        result: expected,
      })
    }
  })
})
