// @ouro.bot/friends/rust-core — the TypeScript bridge to the Rust core (`crates/ouro-friends`),
// compiled to WebAssembly (`crates/ouro-friends-wasm`).
//
// The Rust core is the canonical implementation of the wire format and the record model; the
// TypeScript package stays the reference fallback. `loadRustCore()` returns a typed facade when the
// WASM build is present next to the package and `null` when it is not, so nothing here is required
// at runtime and no native binary ever ships. The facade is pure: callers keep their own storage
// (any `FriendStore`, in any language) and pass records, keys and clocks through it.
import { randomBytes as nodeRandomBytes } from "node:crypto"

import type { FriendRecord } from "../types"
import type { EvaluateRoomScopesPureInput, RoomScopeEvaluation } from "../room-grants"

export type FriendsKind = "profile_share" | "mission_share" | "coordination" | "message"

export interface RustStructuredProof {
  alg: "EdDSA"
  sig: string
  signerDid: string
  signerKeyId: string
  canon: "JCS"
}

export interface RustSealedEnvelope {
  v: number
  sealed: { v: number; ePk: string; n: string; ct: string }
}

export type RustOpenResult =
  | {
      ok: true
      envelope: Record<string, unknown>
      fromAgentId: string
      signerDid: string
      signerKeyId: string
      friendsKind: FriendsKind
    }
  | { ok: false; error: "unseal_failed" | "malformed_plaintext" | "recipient_mismatch" }

export type RustBindingResult =
  | { ok: true; bound: boolean; bindingId?: string; seenKey?: string }
  | { ok: false; reason: string }

export interface RustBindingOptions {
  recipientDid: string
  /** Only `isSeen` is consulted; the check never marks the ledger. */
  seen: { isSeen(key: string): boolean }
  now: Date | number
  rejectUnboundEnvelopes?: boolean
  maxAgeMs?: number
  delegatedMaxAgeMs?: number
  maxFutureSkewMs?: number
}

/** The functions the wasm-bindgen module exports (see crates/ouro-friends-wasm). */
export interface RawRustCore {
  jcsString(json: string): string
  ed25519PublicForSeed(seed: Uint8Array): Uint8Array
  x25519PublicForSecret(secret: Uint8Array): Uint8Array
  signEnvelope(envelope: string, seed: Uint8Array, signerDid: string, signerKeyId: string): string
  verifyEnvelopeSignature(envelope: string, proof: string, signerPublic: Uint8Array): boolean
  sealEnvelope(
    envelope: string,
    friendsKind: string,
    signerDid: string,
    signerKeyId: string,
    signerSeed: Uint8Array,
    recipientDid: string,
    recipientX25519Public: Uint8Array,
    bindingId: string,
    ephemeralSecret: Uint8Array,
    nonce: Uint8Array,
  ): string
  openSealedEnvelope(sealed: string, recipientDid: string, secret: Uint8Array, publicKey: Uint8Array): string
  checkEnvelopeBinding(opened: string, recipientDid: string, seenKeys: string, nowMs: number, options: string): string
  normalizeFriendRecord(raw: string, now: string): string
  isSafeRecordId(id: string): boolean
  isGrantEffective(grant: string, nowMs: number): boolean
  isTrustLevel(level: string): boolean
  isGrantableRoomScope(scope: string): boolean
  isSealedRoomScope(scope: string): boolean
  isRoomGrantEffective(grant: string, nowMs: number): boolean
  evaluateRoomScopes(input: string): string
}

export interface RustCore {
  jcsString(value: unknown): string
  ed25519PublicForSeed(seed: Uint8Array): Uint8Array
  x25519PublicForSecret(secret: Uint8Array): Uint8Array
  signEnvelope(input: { envelope: unknown; seed: Uint8Array; signerDid: string; signerKeyId: string }): RustStructuredProof
  verifyEnvelopeSignature(input: { envelope: unknown; proof: RustStructuredProof | string; signerPublicKey: Uint8Array }): boolean
  /** Sign-then-seal, drawing a fresh message id, ephemeral key and nonce per call. */
  sealEnvelope(input: {
    envelope: Record<string, unknown>
    friendsKind: FriendsKind
    from: { did: string; keyId: string; ed25519Seed: Uint8Array }
    recipientDid: string
    recipientX25519Public: Uint8Array
  }): RustSealedEnvelope
  openSealedEnvelope(input: {
    sealedEnvelope: RustSealedEnvelope
    recipientDid: string
    recipientX25519Secret: Uint8Array
    recipientX25519Public: Uint8Array
  }): RustOpenResult
  checkEnvelopeBinding(opened: Extract<RustOpenResult, { ok: true }>, options: RustBindingOptions): RustBindingResult
  /** A raw `.ouro/friends/<id>.json` document as the store would read it, or `null` when unreadable. */
  normalizeFriendRecord(raw: unknown, now?: Date): FriendRecord | null
  isSafeRecordId(id: string): boolean
  isGrantEffective(grant: unknown, now?: Date): boolean
  isTrustLevel(level: unknown): boolean
  isGrantableRoomScope(scope: unknown): boolean
  isSealedRoomScope(scope: unknown): boolean
  isRoomGrantEffective(grant: unknown, now?: Date): boolean
  evaluateRoomScopes(input: EvaluateRoomScopesPureInput): RoomScopeEvaluation
}

export interface LoadRustCoreOptions {
  /** Defaults to the CommonJS `require` of this module. */
  require?: (id: string) => unknown
  /** Defaults to the `wasm/` directory produced by `npm run build:wasm`, beside `dist/`. */
  modulePath?: string
  /** Defaults to `node:crypto`. */
  randomBytes?: (size: number) => Uint8Array
}

export const DEFAULT_WASM_MODULE_PATH = "../../wasm/ouro_friends_wasm.js"

const REQUIRED_EXPORTS: readonly (keyof RawRustCore)[] = [
  "jcsString",
  "ed25519PublicForSeed",
  "x25519PublicForSecret",
  "signEnvelope",
  "verifyEnvelopeSignature",
  "sealEnvelope",
  "openSealedEnvelope",
  "checkEnvelopeBinding",
  "normalizeFriendRecord",
  "isSafeRecordId",
  "isGrantEffective",
  "isTrustLevel",
  "isGrantableRoomScope",
  "isSealedRoomScope",
  "isRoomGrantEffective",
  "evaluateRoomScopes",
]

function toMillis(now: Date | number): number {
  return typeof now === "number" ? now : now.getTime()
}

/** Wrap a raw wasm-bindgen module in the typed facade. */
export function createRustCore(raw: RawRustCore, randomBytes: (size: number) => Uint8Array = nodeRandomBytes): RustCore {
  return {
    jcsString: (value) => raw.jcsString(JSON.stringify(value)),
    ed25519PublicForSeed: (seed) => raw.ed25519PublicForSeed(seed),
    x25519PublicForSecret: (secret) => raw.x25519PublicForSecret(secret),
    signEnvelope: ({ envelope, seed, signerDid, signerKeyId }) =>
      JSON.parse(raw.signEnvelope(JSON.stringify(envelope), seed, signerDid, signerKeyId)) as RustStructuredProof,
    verifyEnvelopeSignature: ({ envelope, proof, signerPublicKey }) =>
      raw.verifyEnvelopeSignature(JSON.stringify(envelope), JSON.stringify(proof), signerPublicKey),
    sealEnvelope: ({ envelope, friendsKind, from, recipientDid, recipientX25519Public }) => {
      const bindingId = Buffer.from(randomBytes(16)).toString("base64url")
      return JSON.parse(
        raw.sealEnvelope(
          JSON.stringify(envelope),
          friendsKind,
          from.did,
          from.keyId,
          from.ed25519Seed,
          recipientDid,
          recipientX25519Public,
          bindingId,
          randomBytes(32),
          randomBytes(24),
        ),
      ) as RustSealedEnvelope
    },
    openSealedEnvelope: ({ sealedEnvelope, recipientDid, recipientX25519Secret, recipientX25519Public }) =>
      JSON.parse(
        raw.openSealedEnvelope(JSON.stringify(sealedEnvelope), recipientDid, recipientX25519Secret, recipientX25519Public),
      ) as RustOpenResult,
    checkEnvelopeBinding: (opened, options) => {
      const { recipientDid, seen, now, ...rest } = options
      const binding = opened.envelope.binding as { id?: unknown } | null | undefined
      const key = typeof binding?.id === "string" ? `mid:${opened.fromAgentId}:${binding.id}` : undefined
      const seenKeys = key !== undefined && seen.isSeen(key) ? [key] : []
      return JSON.parse(
        raw.checkEnvelopeBinding(JSON.stringify(opened), recipientDid, JSON.stringify(seenKeys), toMillis(now), JSON.stringify(rest)),
      ) as RustBindingResult
    },
    normalizeFriendRecord: (value, now = new Date()) =>
      JSON.parse(raw.normalizeFriendRecord(JSON.stringify(value), now.toISOString())) as FriendRecord | null,
    isSafeRecordId: (id) => raw.isSafeRecordId(id),
    isGrantEffective: (grant, now = new Date()) => raw.isGrantEffective(JSON.stringify(grant), now.getTime()),
    isTrustLevel: (level) => typeof level === "string" && raw.isTrustLevel(level),
    isGrantableRoomScope: (scope) => typeof scope === "string" && raw.isGrantableRoomScope(scope),
    isSealedRoomScope: (scope) => typeof scope === "string" && raw.isSealedRoomScope(scope),
    isRoomGrantEffective: (grant, now = new Date()) => raw.isRoomGrantEffective(JSON.stringify(grant), now.getTime()),
    evaluateRoomScopes: (input) => JSON.parse(raw.evaluateRoomScopes(JSON.stringify(input))) as RoomScopeEvaluation,
  }
}

/** Load the Rust core, or `null` when the WASM build is not installed or is incomplete. Never throws. */
export function loadRustCore(options: LoadRustCoreOptions = {}): RustCore | null {
  let raw: unknown
  try {
    const load = options.require ?? require
    raw = load(options.modulePath ?? DEFAULT_WASM_MODULE_PATH)
  } catch {
    return null
  }
  const candidate = raw as Partial<Record<keyof RawRustCore, unknown>> | null
  if (!candidate || REQUIRED_EXPORTS.some((name) => typeof candidate[name] !== "function")) return null
  return createRustCore(candidate as unknown as RawRustCore, options.randomBytes)
}
