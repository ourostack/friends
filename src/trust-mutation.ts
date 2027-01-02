// setFriendTrust — structured-result port of the harness's `friend.update`.
//
// Sets a friend's trust level. Mirrors the harness behavior of writing BOTH
// `trustLevel` and `role` to the same level (so the record's coarse role tracks
// its trust). A missing friend is a normal `not_found` result, never a throw.
import { retryOnStale } from "./record-update"
import { emitNervesEvent } from "./observability"
import type { FriendStore } from "./store"
import type { FriendRecord, TrustLevel } from "./types"
import { canTakeDefaultTrust, isDefaultHow, nextTrustSource } from "./trust-source"
import type { TrustSourceInput } from "./trust-source"
import type { FriendOpResult } from "./results"
import type { AuditSink, ControlPlaneAuditRecord } from "./audit"
import type { TrustBasis } from "./trust-explanation"
import { resolveAgentIdentity } from "./identity"

/** Optional control-plane context for a trust mutation (Bug B). When a `sink` is
 * supplied, a successful mutation appends one append-only control-plane audit
 * record carrying WHO (`actor`), the `basis` and `originSense`, and WHEN. All
 * fields are optional so the existing 3-arg callers are unaffected. */
export interface SetFriendTrustContext {
  actor?: string
  originSense?: string
  basis?: TrustBasis
  sink?: AuditSink
  /** How the level was set. Absent means a direct choice whose words weren't recorded.
   * Anything but `owner` or `direct` is a default, which only a record with no level takes. */
  source?: TrustSourceInput
}

const TRUST_RANK: Record<TrustLevel, number> = { stranger: 1, acquaintance: 2, friend: 3, family: 4 }

export async function setFriendTrust(
  store: FriendStore,
  friendId: string,
  level: TrustLevel,
  ctx?: SetFriendTrustContext,
): Promise<FriendOpResult> {
  return retryOnStale(async () => {
  emitNervesEvent({
    component: "friends",
    event: "friends.trust_set",
    message: "set friend trust",
    meta: { level },
  })

  const current = await store.get(friendId)
  if (!current) {
    // not_found is an early return BEFORE any mutation — and so writes NO audit
    // record. The control-plane log captures actual standing changes only.
    return { ok: false, status: "not_found", message: "friend record not found" }
  }

  const updatedAt = new Date().toISOString()
  const trustSource = nextTrustSource(current, level, updatedAt, {
    how: "direct",
    ...(ctx?.actor !== undefined ? { by: ctx.actor } : {}),
    ...ctx?.source,
  })
  if (isDefaultHow(trustSource.how) && !canTakeDefaultTrust(current)) {
    return {
      ok: false,
      status: "conflict_requires_operator",
      message: `"${current.name}" (${current.id}) already has a level, or one somebody chose, or was reset after an identity change; a default can't change it, so ask the owner`,
    }
  }
  // Finding 10: a legacy record grant must not survive a move below family, or a
  // later re-promotion would silently revive it. Drop it on any such change.
  const suspendsDelegation = level !== "family" && current.delegationGrant !== undefined
  const { delegationGrant: _dropped, ...withoutGrant } = current
  // An explicit raise supersedes the DID-change reset marker.
  const raised = TRUST_RANK[level] > TRUST_RANK[current.trustLevel ?? "stranger"]
  const base: FriendRecord = suspendsDelegation ? withoutGrant : current
  const { trustReset: _resolvedReset, ...baseWithoutReset } = base
  const updated: FriendRecord = {
    ...(raised ? baseWithoutReset : base),
    trustLevel: level,
    role: level,
    trustSource,
    updatedAt,
  }
  await store.put(updated.id, updated, { expectedGeneration: current.recordGeneration })

  // Bug B — append one control-plane audit record on the successful mutation. The
  // `targetDid` is the record's durable identity DID (identity.did, falling back to
  // the migrated a2a.did via resolveAgentIdentity). `actor` defaults to the literal
  // "unknown" when the caller threads no context. No sink ⇒ a clean no-op.
  //
  // NOTE (finding 6-B): the append runs AFTER store.put, so it is best-effort with
  // respect to the mutation — if the sink append throws/crashes, the trust change is
  // already persisted but the audit line may be missing. We keep this ordering on
  // purpose (the mutation is the source of truth; the audit is an observability log,
  // not a 2-phase-commit participant). A throwing sink rejects this call so the caller
  // still sees the failure; it does not roll back the already-applied mutation.
  if (ctx?.sink) {
    const targetDid = resolveAgentIdentity(current.agentMeta).did
    const record: ControlPlaneAuditRecord = {
      action: "set_trust",
      targetId: current.id,
      ...(targetDid !== undefined ? { targetDid } : {}),
      level,
      ...(ctx.basis !== undefined ? { basis: ctx.basis } : {}),
      actor: ctx.actor ?? "unknown",
      ...(ctx.originSense !== undefined ? { originSense: ctx.originSense } : {}),
      ts: updatedAt,
    }
    await ctx.sink.append(record)
  }

  return { ok: true, status: "updated", record: updated, ...(suspendsDelegation ? { delegationSuspended: true } : {}) }
  })
}
