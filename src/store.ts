// Friend store abstraction.
// All friend persistence goes through FriendStore -- no friend module imports `fs` directly.

import type { ExternalId, FriendRecord } from "./types"

/** Untrusted create request. The store constructs every persisted field other
 * than the stable ID and display label; callers cannot seed relationship or
 * authority state through identity admission. */
export type ExternalIdCreateCandidate = Pick<FriendRecord, "id" | "name">

export type ExternalIdClaimTarget =
  | { kind: "create"; record: ExternalIdCreateCandidate }
  | { kind: "link"; friendId: string }

export interface ExternalIdClaimInput {
  externalId: ExternalId
  target: ExternalIdClaimTarget
}

export type ExternalIdClaimResult =
  | { ok: true; status: "created" | "linked" | "already_claimed"; record: FriendRecord }
  | { ok: false; status: "collision"; existingFriendId: string }
  | { ok: false; status: "not_found" }

/** Options for a friend-record write. `expectedGeneration` makes the write a compare-and-set: the store refuses it
 * (StaleRecordError) unless the stored record still carries exactly that `recordGeneration`, so a read-modify-write
 * can never overwrite a concurrent change such as a trust downgrade. */
export interface PutOptions {
  expectedGeneration?: number
}

/** A compare-and-set write lost the race: the stored record changed since the caller read it. Re-read and retry. */
export class StaleRecordError extends Error {
  readonly code = "stale_record"
  constructor(readonly recordId: string) {
    super("friend record changed since it was read")
    this.name = "StaleRecordError"
  }
}

/** More than one friend record holds an external identity, as while it moves between them, so whose it is can't be said. */
export class AmbiguousIdentityError extends Error {
  readonly code = "ambiguous_identity"
  constructor() {
    super("external identity is ambiguously bound to multiple friends")
    this.name = "AmbiguousIdentityError"
  }
}

// Domain-specific store for friend records.
// Implementations store unified friend records.
export interface FriendStore {
  get(id: string): Promise<FriendRecord | null>
  put(id: string, record: FriendRecord, options?: PutOptions): Promise<void>
  delete(id: string): Promise<void>
  findByExternalId(provider: string, externalId: string, tenantId?: string): Promise<FriendRecord | null>
  /** Drop any durable claim that would re-attach this external id to `friendId` on
   * the next read. Stores that keep a claim journal implement it; unlink calls it
   * before rewriting the record. */
  releaseExternalId?(friendId: string, externalId: ExternalId): Promise<void>
  hasAnyFriends?(): Promise<boolean>
  listAll?(): Promise<FriendRecord[]>
  /** The same people for one answer that looks them up many times: what it has read once it doesn't read again. */
  readingOnce?(): FriendReader
}

/** What looking people up needs of a store. */
export type FriendReader = Pick<FriendStore, "get" | "findByExternalId" | "listAll">

export interface ExternalIdClaimStore extends FriendStore {
  claimExternalId(input: ExternalIdClaimInput): Promise<ExternalIdClaimResult>
}
