#!/usr/bin/env node
// Regenerates fixtures/golden/*.json from the TypeScript implementation (run `npm run build`
// first). The vectors are the cross-language contract: `cargo test` and `vitest` both replay
// them, so the Rust core and the TypeScript package cannot drift apart without a test failing.
"use strict"

const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const sodium = require("libsodium-wrappers")

const dist = path.join(__dirname, "..", "dist")
const a2a = require(path.join(dist, "a2a-client"))
const { FileFriendStore } = require(path.join(dist, "store-file"))
const { FileGrantStore } = require(path.join(dist, "grant-store-file"))
const { isGrantEffective } = require(path.join(dist, "grants"))
const { setFriendTrust } = require(path.join(dist, "trust-mutation"))
const { StaleRecordError } = require(path.join(dist, "store"))
const { isSafeRecordId } = require(path.join(dist, "util", "safe-id"))
const { strictPolicy, trustImpliedPolicy, tieredPolicy } = require(path.join(dist, "consent"))

const outDir = path.join(__dirname, "..", "fixtures", "golden")
const hex = (bytes) => Buffer.from(bytes).toString("hex")
const bytes = (fill) => Uint8Array.from({ length: 32 }, (_, i) => (fill + i * 7) & 0xff)
const write = (name, value) => fs.writeFileSync(path.join(outDir, name), `${JSON.stringify(value, null, 2)}\n`)

function party(name, edFill, xFill) {
  const seed = bytes(edFill)
  const ed = sodium.crypto_sign_seed_keypair(seed)
  const xSecret = bytes(xFill)
  const xPublic = sodium.crypto_scalarmult_base(xSecret)
  const did = `did:key:z${name}${hex(ed.publicKey).slice(0, 24)}`
  return {
    name,
    did,
    keyId: `${did}#key-1`,
    ed25519Seed: hex(seed),
    ed25519Public: hex(ed.publicKey),
    x25519Secret: hex(xSecret),
    x25519Public: hex(xPublic),
    _edPriv: ed.privateKey,
    _xSecret: xSecret,
    _xPublic: xPublic,
  }
}

const publicView = ({ _edPriv, _xSecret, _xPublic, ...rest }) => rest

async function generateA2a() {
  const alice = party("alice", 1, 101)
  const bob = party("bob", 33, 151)
  const from = (p) => ({ did: p.did, keyId: p.keyId, ed25519Priv: p._edPriv })

  const jcsInputs = [
    { a: 1, b: [true, null, "x"], c: { z: 1, y: 2 } },
    { "\u00e9": 1, e: 2, "\ud83d\ude00": 3, "\uff5e": 4 },
    [1e21, 1e-7, 0.1, -0, 123456789012345680000, 5e-324, 1.7976931348623157e308, 100, 4.5],
    { s: "line\u2028sep \"quoted\" back\\slash \u0007 ctrl \u007f del" },
    {},
    [],
    "scalar",
  ]
  const jcs = jcsInputs.map((value) => ({ value, canonical: a2a.jcsString(value) }))

  const envelope = {
    fromAgentId: alice.did,
    toAgentId: bob.did,
    issuedAt: "2026-01-01T00:00:00.000Z",
    subject: "caf\u00e9 \u2603 \ud83d\ude00",
    payload: { count: 3, ratio: 0.25, tags: ["b", "a"], nested: { z: null, a: false } },
  }
  const proof = a2a.signEnvelope({ sodium, envelope, signerEd25519Priv: alice._edPriv, signerDid: alice.did, signerKeyId: alice.keyId })
  const tampered = { ...envelope, payload: { ...envelope.payload, count: 4 } }
  const signed = {
    envelope,
    proof,
    proofString: a2a.serializeProof(proof),
    verifies: a2a.verifyEnvelopeSignature({ sodium, envelope, proof, signerEd25519Pub: sodium.from_hex(alice.ed25519Public) }),
    tampered: {
      envelope: tampered,
      verifies: a2a.verifyEnvelopeSignature({ sodium, envelope: tampered, proof, signerEd25519Pub: sodium.from_hex(alice.ed25519Public) }),
    },
    wrongSigner: {
      verifies: a2a.verifyEnvelopeSignature({ sodium, envelope, proof, signerEd25519Pub: sodium.from_hex(bob.ed25519Public) }),
    },
  }

  // Sealed by the real TypeScript implementation (random ephemeral + nonce): Rust must open them.
  const sealedKinds = ["message", "profile_share", "coordination"].map((friendsKind) => {
    const sealed = a2a.sealEnvelope({
      sodium,
      envelope: { ...envelope, subject: `${envelope.subject} / ${friendsKind}` },
      friendsKind,
      fromIdentity: from(alice),
      recipientDid: bob.did,
      recipientX25519Pub: bob._xPublic,
    })
    const opened = a2a.openSealedEnvelope({
      sodium,
      sealedEnvelope: sealed,
      recipientDid: bob.did,
      recipientIdentity: { x25519Priv: bob._xSecret, x25519Pub: bob._xPublic },
    })
    return { friendsKind, sealed, opened }
  })

  const first = sealedKinds[0]
  const retargeted = {
    description: "sealed to bob, opened claiming to be carol: the AEAD associated data rejects it",
    recipientDid: "did:key:zcarol",
    sealed: first.sealed,
    error: a2a.openSealedEnvelope({
      sodium,
      sealedEnvelope: first.sealed,
      recipientDid: "did:key:zcarol",
      recipientIdentity: { x25519Priv: bob._xSecret, x25519Pub: bob._xPublic },
    }).error,
  }
  const flip = (b64) => {
    const raw = Buffer.from(b64, "base64")
    raw[0] ^= 0x01
    return raw.toString("base64")
  }
  const tamperedSealed = { ...first.sealed, sealed: { ...first.sealed.sealed, ct: flip(first.sealed.sealed.ct) } }
  const tamperedBlob = {
    description: "one ciphertext bit flipped",
    sealed: tamperedSealed,
    error: a2a.openSealedEnvelope({
      sodium,
      sealedEnvelope: tamperedSealed,
      recipientDid: bob.did,
      recipientIdentity: { x25519Priv: bob._xSecret, x25519Pub: bob._xPublic },
    }).error,
  }
  const wrongKey = {
    description: "opened with another party's key",
    sealed: first.sealed,
    error: a2a.openSealedEnvelope({
      sodium,
      sealedEnvelope: first.sealed,
      recipientDid: bob.did,
      recipientIdentity: { x25519Priv: alice._xSecret, x25519Pub: alice._xPublic },
    }).error,
  }

  // Deterministic seal: fixed ephemeral secret and nonce, so Rust must reproduce the bytes exactly.
  const ephemeralSecret = bytes(201)
  const nonce = Uint8Array.from({ length: 24 }, (_, i) => (i * 11 + 5) & 0xff)
  const plaintext = new TextEncoder().encode(JSON.stringify({ hello: "wörld", n: [1, 2, 3] }))
  const ePk = sodium.crypto_scalarmult_base(ephemeralSecret)
  const shared = sodium.crypto_scalarmult(ephemeralSecret, bob._xPublic)
  const transcript = new Uint8Array([...shared, ...ePk, ...bob._xPublic])
  const key = sodium.crypto_generichash(32, transcript, null)
  const ad = new TextEncoder().encode(a2a.jcsString({ recipientDid: bob.did, v: 1 }))
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, ad, null, nonce, key)
  const b64 = (u8) => sodium.to_base64(u8, sodium.base64_variants.ORIGINAL)
  const deterministic = {
    plaintext: Buffer.from(plaintext).toString("utf8"),
    recipientDid: bob.did,
    ephemeralSecret: hex(ephemeralSecret),
    nonce: hex(nonce),
    blob: { v: 1, ePk: b64(ePk), n: b64(nonce), ct: b64(ct) },
  }

  // Binding / replay scenarios, with expectations produced by the TypeScript check.
  const issuedAt = Date.parse("2026-01-01T00:00:00.000Z")
  const bindingId = "AAAAAAAAAAAAAAAAAAAAAA"
  const boundEnvelope = { ...envelope, binding: { to: bob.did, kind: "message", id: bindingId } }
  const scenario = (description, mutate, input = {}) => {
    const opened = { ok: true, envelope: structuredClone(boundEnvelope), fromAgentId: alice.did, signerDid: alice.did, signerKeyId: alice.keyId, friendsKind: "message" }
    mutate(opened)
    const seenKeys = input.seenKeys ?? []
    const seen = { isSeen: (k) => seenKeys.includes(k), markSeen: () => {} }
    const options = input.options ?? {}
    const now = input.now ?? issuedAt + 1000
    const result = a2a.checkEnvelopeBinding(opened, { recipientDid: input.recipientDid ?? bob.did, seen, now, ...options })
    return { description, opened, recipientDid: input.recipientDid ?? bob.did, seenKeys, now, options, result }
  }
  const binding = [
    scenario("fresh bound envelope is accepted", () => {}),
    scenario("same message id seen before is a replay", () => {}, { seenKeys: [`mid:${alice.did}:${bindingId}`] }),
    scenario("another sender may reuse the id", (o) => { o.fromAgentId = "did:key:zother" }, { seenKeys: [`mid:${alice.did}:${bindingId}`] }),
    scenario("signed recipient differs from the opener", () => {}, { recipientDid: "did:key:zcarol" }),
    scenario("signed kind differs from the sealed kind", (o) => { o.friendsKind = "coordination" }),
    scenario("binding with an extra key is malformed", (o) => { o.envelope.binding.extra = 1 }),
    scenario("binding id of the wrong shape is malformed", (o) => { o.envelope.binding.id = "short" }),
    scenario("binding that is not an object is malformed", (o) => { o.envelope.binding = "nope" }),
    scenario("envelope older than the max age is stale", () => {}, { now: issuedAt + 8 * 24 * 3600 * 1000 }),
    scenario("envelope issued too far in the future is stale", () => {}, { now: issuedAt - 10 * 60 * 1000 }),
    scenario("delegation is held to the short window", (o) => { o.envelope.onBehalfOf = "someone" }, { now: issuedAt + 11 * 60 * 1000 }),
    scenario("delegation without a binding is refused", (o) => { o.envelope.onBehalfOf = "someone"; delete o.envelope.binding }),
    scenario("approval answer without a binding is refused", (o) => { o.envelope.approvalAnswer = { ok: true }; delete o.envelope.binding }),
    scenario("approval answer outside a message is malformed", (o) => { o.envelope.approvalAnswer = { ok: true }; o.envelope.binding.kind = "coordination"; o.friendsKind = "coordination" }),
    scenario("unbound envelope is accepted unless refused by policy", (o) => { delete o.envelope.binding }),
    scenario("unbound envelope refused when policy requires binding", (o) => { delete o.envelope.binding }, { options: { rejectUnboundEnvelopes: true } }),
    scenario("issuedAt without a zone is stale", (o) => { o.envelope.issuedAt = "2026-01-01T00:00:00" }),
    scenario("issuedAt with an offset is parsed", (o) => { o.envelope.issuedAt = "2026-01-01T01:00:00.000+01:00" }),
  ]

  write("a2a.json", {
    description: "Ed25519 / X25519 JCS signed and sealed A2A envelopes generated by the TypeScript implementation.",
    parties: { alice: publicView(alice), bob: publicView(bob) },
    jcs,
    signed,
    sealed: sealedKinds.map(({ friendsKind, sealed, opened }) => ({ friendsKind, sealed, opened })),
    negative: { retargeted, tampered: tamperedBlob, wrongKey },
    deterministicSeal: deterministic,
    binding,
  })
}

const NOW = "2026-02-03T04:05:06.000Z"

const fullRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  recordIncarnation: "inc-0001",
  recordGeneration: 7,
  name: "Example Peer",
  role: "friend",
  trustLevel: "friend",
  admissionState: "active",
  initiativePolicy: "reactive_only",
  relationshipPolicy: {
    preferences: {
      reply_style: { value: "brief", provenance: "stated", updatedAt: "2026-01-02T03:04:05.000Z" },
      quiet_hours: { value: 22, provenance: "observed", updatedAt: "2026-01-03T03:04:05.000Z", expiresAt: "2027-01-03T03:04:05.000Z" },
    },
  },
  capabilityProfileId: "profile-basic",
  connections: [{ name: "Sample Relation", relationship: "colleague" }],
  externalIds: [
    { provider: "a2a-agent", externalId: "did:key:zpeer", linkedAt: "2026-01-01T00:00:00.000Z" },
    { provider: "github", externalId: "example-user", tenantId: "tenant-1", linkedAt: "2026-01-02T00:00:00.000Z" },
  ],
  tenantMemberships: ["tenant-1"],
  toolPreferences: { github: "prefer-issues" },
  notes: {
    timezone: { value: "UTC", savedAt: "2026-01-01T00:00:00.000Z", shareable: true },
    likes: { value: "tea", savedAt: "2026-01-02T00:00:00.000Z", provenance: { assertedBy: { agentId: "agent-1", agentName: "Agent One" }, origin: "first_party" } },
  },
  importedNotes: {
    "agent-2": { color: { value: "green", savedAt: "2026-01-04T00:00:00.000Z", importedAt: "2026-01-05T00:00:00.000Z", assertedBy: { agentId: "agent-2", agentName: "Agent Two" } } },
  },
  importedExternalIds: [
    { provider: "email-address", externalId: "peer@example.com", assertedBy: { agentId: "agent-2", agentName: "Agent Two" }, importedAt: "2026-01-05T00:00:00.000Z" },
  ],
  trustReset: { at: "2026-01-06T00:00:00.000Z", reason: "did_changed", previousDid: "did:key:zold", previousTrust: "family" },
  trustSource: { level: "friend", how: "owner", at: "2026-01-06T00:00:00.000Z", by: "agent:stdio", words: "we climb together", from: "sam" },
  totalTokens: 12345,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-06T00:00:00.000Z",
  schemaVersion: 1,
  kind: "agent",
  agentMeta: {
    bundleName: "peer.ouro",
    familiarity: 4,
    sharedMissions: ["mission-a", "mission-b"],
    outcomes: [],
    identity: { did: "did:key:zpeer", pinnedKey: "AAAAbbbbCCCC", handle: "peer-handle", pinnedAt: "2026-01-01T00:00:00.000Z" },
    a2a: {
      cardUrl: "https://peer.example/card.json",
      endpointUrl: "https://peer.example/a2a",
      agentId: "did:key:zpeer",
      protocolVersion: "0.3",
      relay: { url: "https://relay.example", handle: "peer-handle" },
      did: "did:key:zpeer",
    },
    mailbox: { repo: "example/mailbox", selfOutboxAgentId: "self-outbox" },
  },
}

const minimalRecord = {
  id: "plain-friend",
  name: "Plain Friend",
  externalIds: [],
  tenantMemberships: [],
  toolPreferences: {},
  notes: {},
  totalTokens: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  schemaVersion: 1,
}

async function withStore(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "golden-friends-"))
  try {
    return await run(dir, new FileFriendStore(path.join(dir, "friends")))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function normalizeViaStore(raw) {
  return withStore(async (dir) => {
    const friendsDir = path.join(dir, "friends")
    fs.writeFileSync(path.join(friendsDir, `${raw.id}.json`), JSON.stringify(raw))
    return new FileFriendStore(friendsDir).get(raw.id)
  })
}

async function generateFriends() {
  const normalization = []
  const addNormalization = async (description, raw) => {
    normalization.push({ description, raw, expected: await normalizeViaStore(raw) })
  }
  await addNormalization("every field populated, including AgentMeta.identity and a2a", fullRecord)
  await addNormalization("minimal legacy record gains defaults", minimalRecord)
  await addNormalization("invalid trustLevel is rejected back to the safe default", { ...minimalRecord, id: "bad-trust", trustLevel: "root" })
  await addNormalization("invalid admission and initiative values are rejected", { ...minimalRecord, id: "bad-enums", admissionState: "maybe", initiativePolicy: "always" })
  await addNormalization("trusted role without a trustLevel stays strict", { ...minimalRecord, id: "role-only", role: "family" })
  await addNormalization("legacy a2a.mailbox migrates to the top-level mailbox", {
    ...fullRecord,
    id: "legacy-mailbox",
    agentMeta: { bundleName: "legacy.ouro", familiarity: 1, sharedMissions: [], outcomes: [], a2a: { agentId: "did:key:zlegacy", mailbox: { repo: "example/legacy", selfOutboxAgentId: "legacy-out" } } },
  })
  await addNormalization("agentMeta on a human record is dropped", { ...minimalRecord, id: "human-meta", kind: "human", agentMeta: fullRecord.agentMeta })
  await addNormalization("malformed delegationGrant is dropped", { ...minimalRecord, id: "bad-grant", delegationGrant: { scope: "everything", grantedAt: "nope", source: "x" } })
  await addNormalization("well-formed delegationGrant is kept", { ...minimalRecord, id: "good-grant", trustLevel: "family", role: "family", delegationGrant: { scope: "principal_commands", grantedAt: "2026-01-01T00:00:00.000Z", source: "operator" } })

  await addNormalization("trustSource with an unknown how is dropped", { ...minimalRecord, id: "bad-source", trustSource: { level: "friend", how: "guessed", at: NOW } })

  const trustTransitions = []
  for (const [from, to, hasGrant, source] of [
    ["stranger", "friend", false],
    ["friend", "family", false],
    ["family", "acquaintance", true],
    ["family", "stranger", false],
    ["friend", "friend", false, { level: "friend", how: "owner", at: NOW, words: "we climb together" }],
    ["acquaintance", "acquaintance", false, { level: "acquaintance", how: "shared_group", at: NOW, from: "group:g1" }],
  ]) {
    const raw = { ...minimalRecord, id: "transition", trustLevel: from, role: from }
    if (source) raw.trustSource = source
    if (hasGrant) raw.delegationGrant = { scope: "principal_commands", grantedAt: "2026-01-01T00:00:00.000Z", source: "operator" }
    const outcome = await withStore(async (_dir, store) => {
      await store.put("transition", raw)
      const result = await setFriendTrust(store, "transition", to)
      const after = await store.get("transition")
      return { status: result.status, ok: result.ok, trustLevel: after.trustLevel, role: after.role, hasDelegationGrant: after.delegationGrant !== undefined, recordGeneration: after.recordGeneration, trustSourceHow: after.trustSource.how, trustSourceWords: after.trustSource.words ?? null }
    })
    trustTransitions.push({ from, to, hadDelegationGrant: hasGrant, raw, outcome })
  }
  const missing = await withStore(async (_dir, store) => {
    const result = await setFriendTrust(store, "absent", "friend")
    return { status: result.status, ok: result.ok }
  })

  const ids = [
    "11111111-1111-4111-8111-111111111111", "alice", "a.b_c-d", "A1", "x",
    "", ".", "..", "../etc/passwd", "a/b", "a\\b", ".hidden", "-lead", "_grants", "a\u0000b", "a b", "caf\u00e9", "trail\n", "/abs",
  ].map((id) => ({ id, safe: isSafeRecordId(id) }))

  const pathTraversal = await withStore(async (dir, store) => {
    const outcomes = []
    for (const id of ["../escape", "a/b", "..", ""]) {
      let rejected = false
      try { await store.put(id, { ...minimalRecord, id }) } catch { rejected = true }
      outcomes.push({ id, rejected })
    }
    return { outcomes, escapedFileExists: fs.existsSync(path.join(dir, "escape.json")) }
  })

  const cas = await withStore(async (_dir, store) => {
    const steps = []
    const attempt = async (label, id, expectedGeneration) => {
      let status = "saved"
      try { await store.put(id, { ...minimalRecord, id, name: label }, expectedGeneration === undefined ? {} : { expectedGeneration }) } catch (e) { status = e instanceof StaleRecordError ? "stale" : "error" }
      const after = await store.get(id)
      steps.push({ label, id, expectedGeneration: expectedGeneration ?? null, status, generation: after ? after.recordGeneration : null })
    }
    await attempt("create", "cas-record")
    await attempt("update at generation 0", "cas-record", 0)
    await attempt("stale update at generation 0 again", "cas-record", 0)
    await attempt("update at generation 1", "cas-record", 1)
    await attempt("expects an existing record that is absent", "cas-missing", 0)
    await attempt("unconditional overwrite", "cas-record")
    return steps
  })

  write("friends.json", {
    description: "FriendRecord normalization, trust transitions, id allowlist, path traversal and CAS vectors generated by the TypeScript FileFriendStore.",
    now: NOW,
    normalization,
    trustTransitions,
    missingTrustTarget: missing,
    safeIds: ids,
    pathTraversal,
    cas,
  })
}

async function generateGrants() {
  const now = Date.parse("2026-06-01T00:00:00.000Z")
  const base = { id: "g1", subjectKey: "subject-1", recipientAgentId: "agent-1", scope: "identity", grantedAt: "2026-01-01T00:00:00.000Z" }
  const effectiveCases = [
    ["no expiry", {}],
    ["future expiry", { expiresAt: "2026-12-01T00:00:00.000Z" }],
    ["past expiry", { expiresAt: "2026-02-01T00:00:00.000Z" }],
    ["expiry exactly now", { expiresAt: "2026-06-01T00:00:00.000Z" }],
    ["invalid expiry text is treated as expired", { expiresAt: "not-a-date" }],
    ["empty expiry is treated as expired", { expiresAt: "" }],
    ["date-only expiry is treated as expired", { expiresAt: "2027-01-01" }],
    ["revoked", { revokedAt: "2026-03-01T00:00:00.000Z" }],
    ["revoked with a garbage marker", { revokedAt: "x" }],
  ].map(([description, extra]) => {
    const grant = { ...base, ...extra }
    return { description, grant, nowMs: now, effective: isGrantEffective(grant, new Date(now)) }
  })

  const fileCases = []
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "golden-grants-"))
  try {
    const store = new FileGrantStore(dir)
    for (const [name, raw] of [
      ["valid", { ...base, id: "valid" }],
      ["legacy subjectFriendId", { id: "legacy", subjectFriendId: "friend-9", recipientAgentId: "agent-1", scope: "name", grantedAt: "2026-01-01T00:00:00.000Z", schemaVersion: 1 }],
      ["invalid scope", { ...base, id: "badscope", scope: "everything" }],
      ["non-text expiry is kept as text and refused", { ...base, id: "numeric-expiry", expiresAt: 4102444800000 }],
      ["revocation of any type revokes", { ...base, id: "odd-revoke", revokedAt: true }],
    ]) {
      fs.writeFileSync(path.join(dir, `${raw.id}.json`), JSON.stringify(raw))
      fileCases.push({ name, id: raw.id, raw, expected: await store.get(raw.id) })
    }
    let putRejected = false
    try { await store.put("badscope-put", { ...base, id: "badscope-put", scope: "everything" }) } catch { putRejected = true }
    var putInvalidScopeRejected = putRejected
    let traversalRejected = false
    try { await store.put("../x", { ...base, id: "../x" }) } catch { traversalRejected = true }
    var putTraversalRejected = traversalRejected
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const consent = []
  const policies = { strict: strictPolicy, trust_implied: trustImpliedPolicy, tiered: tieredPolicy }
  for (const [policyName, policy] of Object.entries(policies)) {
    for (const trust of ["family", "friend", "acquaintance", "stranger"]) {
      for (const scope of ["name", "identity", "coordinate", "notes:safe", "notes:all", "outcomes", "mission"]) {
        for (const granted of [false, true]) {
          const grants = granted ? [{ ...base, scope }] : []
          const dirForConsent = fs.mkdtempSync(path.join(os.tmpdir(), "golden-consent-"))
          try {
            const gs = new FileGrantStore(dirForConsent)
            for (const g of grants) await gs.put(g.id, g)
            const decision = await policy.consents({ grants: gs, subjectKey: base.subjectKey, recipient: { agentId: base.recipientAgentId, trustLevel: trust }, scope, now: new Date(now) })
            consent.push({ policy: policyName, recipientTrust: trust, scope, hasEffectiveGrant: granted, consents: decision })
          } finally {
            fs.rmSync(dirForConsent, { recursive: true, force: true })
          }
        }
      }
    }
  }

  write("grants.json", { description: "Share-grant effectiveness, file-store scope strictness and consent-policy vectors generated by the TypeScript implementation.", effective: effectiveCases, files: fileCases, putInvalidScopeRejected, putTraversalRejected, consent })
}

async function main() {
  await sodium.ready
  fs.mkdirSync(outDir, { recursive: true })
  await generateA2a()
  await generateFriends()
  await generateGrants()
  console.log(`golden vectors written to ${outDir}`)
}

main().catch((e) => { console.error(e); process.exit(1) })
