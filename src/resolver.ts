// FriendResolver -- resolves external identity into a FriendRecord + channel capabilities.
// Created per-request (per-incoming-message), per-friend.
// Replaces the old ContextResolver: no authority checker, no separate note resolution.

import { randomUUID } from "crypto"
import { userInfo } from "os"
import type { FriendStore, ExternalIdClaimStore, ExternalIdClaimInput } from "./store"
import { UnresolvedIdentityError } from "./store"
import type { IdentityProvider, FriendRecord, ResolvedContext, ExternalId } from "./types"
import { getChannelCapabilities } from "./channel"
import { emitNervesEvent } from "./observability"
import type { RosterStore } from "./roster-store"
import type { RosterVerifier } from "./roster-verifier"
import { evaluateAccountMembership, verifiedCandidate } from "./account-roster"

/** Optional roster context for a cold-contact resolution (Bug C). When supplied AND
 * the candidate's `did` is a key-verified member of the pinned account roster, the
 * resolver seats `family` (attributable to `same_account`) even when the peer is on
 * a different OS user. Constructor-injected (not a `resolve()` arg) so existing
 * `new FriendResolver(store, params)` call sites stay source-compatible. The
 * resolver stays core-clean: the Ed25519 `verifier` arrives via the seam — never an
 * a2a-client import. */
export interface FriendResolverRosterContext {
  store: RosterStore
  accountId: string
  /** The peer's did. PRECONDITION (finding 2): the host has already authenticated
   * that the peer controls this did (the a2a-client sealed-envelope gate runs
   * `DidVerifier` before resolution). The resolver wraps it in a `VerifiedCandidate`
   * on the caller's behalf — so only seed this from a verified inbound identity, never
   * an unauthenticated, peer-claimed string. */
  candidateDid: string
  /** PRECONDITION (finding 1): to actually seat family, this MUST be a cryptographic
   * verifier (`ed25519RosterVerifier`, `grantsFamily: true`). With it absent (the
   * identity-only default), `evaluateAccountMembership` fails closed and the resolver
   * keeps the cold-A2A `stranger` default — never family. */
  verifier?: RosterVerifier
}

export interface FriendResolverParams {
  provider: IdentityProvider
  externalId: string
  tenantId?: string
  displayName: string
  channel: string
}

const CURRENT_SCHEMA_VERSION = 1

// Test seam: when set (including to null), overrides OS detection of the
// machine-owner username so resolver tests are deterministic.
let machineOwnerOverride: string | null | undefined
export function _setMachineOwnerUsernameForTest(value: string | null | undefined): void {
  machineOwnerOverride = value
}

/**
 * The OS username that owns this daemon process, or null if undetectable. The
 * person running the daemon owns this agent + its bundle, so the local friend
 * that names them is the machine owner (family), not a stranger.
 */
export function machineOwnerUsername(): string | null {
  if (machineOwnerOverride !== undefined) return machineOwnerOverride
  try {
    return userInfo().username
  } catch {
    /* v8 ignore next -- defensive: userInfo() only throws when the running user has no passwd entry @preserve */
    return null
  }
}

/**
 * True when (provider, externalId) names the local machine owner — the OS user
 * running the daemon. Matches the bare username or a `user@host` external id.
 */
export function isLocalMachineOwnerIdentity(
  provider: string,
  externalId: string,
  ownerUsername: string | null,
): boolean {
  if (provider !== "local" || !ownerUsername) return false
  return externalId === ownerUsername || externalId.startsWith(`${ownerUsername}@`)
}

function isExternalIdClaimStore(store: FriendStore): store is ExternalIdClaimStore {
  return typeof (store as Partial<ExternalIdClaimStore>).claimExternalId === "function"
}

export class FriendResolver {
  private readonly store: FriendStore
  private readonly params: FriendResolverParams
  private readonly roster?: FriendResolverRosterContext

  constructor(store: FriendStore, params: FriendResolverParams, roster?: FriendResolverRosterContext) {
    this.store = store
    this.params = params
    this.roster = roster
  }

  async resolve(): Promise<ResolvedContext> {
    const friend = await this.resolveOrCreate()
    const channel = getChannelCapabilities(this.params.channel)
    return { friend, channel }
  }

  private async resolveOrCreate(): Promise<FriendRecord> {
    // Try to find existing friend by external ID
    let existing: FriendRecord | null = null
    try {
      existing = await this.store.findByExternalId(
        this.params.provider,
        this.params.externalId,
        this.params.tenantId,
      )
    } catch (error) {
      if (error instanceof UnresolvedIdentityError) throw error
      // Store search failure -- fall through to create new (D16)
    }

    if (existing) return existing

    // Migration: local provider previously used "${username}@${hostname}" format.
    // If no exact match, try finding a friend with old-format external ID.
    /* v8 ignore start -- migration path: only fires when legacy hostname-format friend exists @preserve */
    if (this.params.provider === "local" && !this.params.externalId.includes("@")) {
      try {
        const all = typeof this.store.listAll === "function" ? await this.store.listAll({ requireComplete: true }) : []
        /* v8 ignore start -- migration path: only fires when legacy hostname-format friend exists @preserve */
        const migrationMatch = all.find((f) =>
          f.externalIds.some(
            (eid) => eid.provider === "local" && eid.externalId.startsWith(this.params.externalId + "@"),
          ),
        )
        if (migrationMatch) {
          const now = new Date().toISOString()
          const migrated: FriendRecord = {
            ...migrationMatch,
            externalIds: [
              ...migrationMatch.externalIds,
              { provider: this.params.provider, externalId: this.params.externalId, linkedAt: now },
            ],
            updatedAt: now,
          }
          try {
            await this.store.put(migrated.id, migrated, { expectedGeneration: migrationMatch.recordGeneration })
          } catch {
            // The migration did not persist: hand back the stored record, never an unsaved edit of it.
            return migrationMatch
          }
          emitNervesEvent({
            component: "friends",
            event: "friends.local_id_migrated",
            message: `migrated local friend identity from hostname format to username-only`,
            meta: { friendId: migrationMatch.id, newExternalId: this.params.externalId },
          })
          return migrated
        }
        /* v8 ignore stop */
      } catch (error) {
        if (error instanceof UnresolvedIdentityError) throw error
        // fall through to create new
      }
    }
    /* v8 ignore stop */

    // First encounter -- create new FriendRecord
    const now = new Date().toISOString()
    const externalId: ExternalId = {
      provider: this.params.provider,
      externalId: this.params.externalId,
      linkedAt: now,
      ...(this.params.tenantId !== undefined ? { tenantId: this.params.tenantId } : {}),
    }

    const tenantMemberships: string[] =
      this.params.tenantId ? [this.params.tenantId] : []

    const claimStore = isExternalIdClaimStore(this.store) ? this.store : undefined
    // The first friend imprinted on an empty store becomes family. A store that can't be read is not an empty store:
    // when the check fails the party is NOT the first imprint and lands as a stranger.
    let isFirstImprint = false
    if (typeof this.store.hasAnyFriends === "function") {
      try {
        isFirstImprint = !(await this.store.hasAnyFriends())
      } catch (err) {
        if (claimStore) throw err
        emitNervesEvent({
          level: "error",
          event: "friends.first_imprint_check_failed",
          component: "friends",
          message: "could not read the friend store; treating the party as a stranger",
          meta: { reason: err instanceof Error ? err.message : String(err) },
        })
      }
    } else if (!claimStore) {
      isFirstImprint = true
    }

    const isA2AAgent = this.params.provider === "a2a-agent"
    // Bug C — roster-awareness. When a roster context is injected AND the candidate's
    // did is a key-verified member of the pinned account roster, seat `family` (even
    // on a different OS user). Reuses `evaluateAccountMembership` against the pinned
    // roster fetched from the injected RosterStore. Absent/unverifiable roster ⇒ the
    // OS-owner + cold-A2A default below is unchanged. The resolver never imports
    // a2a-client — the Ed25519 verifier arrives via the injected seam.
    const isRosterFamily = await this.evaluateRosterFamily()
    // The local friend that names the OS user running the daemon is the machine
    // owner (family) — they own the agent + its bundle. Usually this friend already
    // exists as a family/primary hatch imprint; this covers the un-imprinted boss
    // path (e.g. a Workbench boss check-in on a bundle that skipped imprint).
    const isLocalMachineOwner = isLocalMachineOwnerIdentity(
      this.params.provider,
      this.params.externalId,
      machineOwnerUsername(),
    )

    // BlueBubbles group chats route through here as `imessage-handle` with an
    // externalId of the form `group:any;+;<chatHash>`. When the harness auto-
    // creates the group friend at stranger trust, we mark the record so that
    // the trust gate can surface the relationship for explicit acknowledgment
    // later instead of letting messages accumulate silently.
    const isImessageGroup =
      this.params.provider === "imessage-handle" &&
      typeof this.params.externalId === "string" &&
      this.params.externalId.startsWith("group:")
    const notes: Record<string, { value: string; savedAt: string }> = {}
    if (this.params.displayName !== "Unknown") {
      notes.name = { value: this.params.displayName, savedAt: now }
    }
    if (isImessageGroup && !isFirstImprint) {
      notes.autoCreatedGroup = { value: "true", savedAt: now }
    }

    const friend: FriendRecord = {
      id: randomUUID(),
      name: this.params.displayName,
      // Bug C: a key-verified roster member is family (role + trustLevel), overriding
      // the cold-A2A `agent-peer`/`stranger` default. Otherwise the matrix is
      // unchanged: a2a ⇒ agent-peer/stranger; first imprint or machine owner ⇒ family.
      role: isRosterFamily ? "family" : isA2AAgent ? "agent-peer" : isFirstImprint ? "primary" : isLocalMachineOwner ? "family" : "stranger",
      trustLevel: isRosterFamily ? "family" : isA2AAgent ? "stranger" : (isFirstImprint || isLocalMachineOwner) ? "family" : "stranger",
      connections: [],
      externalIds: [externalId],
      tenantMemberships,
      toolPreferences: {},
      notes,
      totalTokens: 0,
      createdAt: now,
      updatedAt: now,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kind: isA2AAgent ? "agent" : "human",
      ...(isA2AAgent ? {
        agentMeta: {
          bundleName: this.params.displayName,
          familiarity: 0,
          sharedMissions: [],
          outcomes: [],
          a2a: { agentId: this.params.externalId },
        },
      } : {}),
    }

    const isDefaultIdentityPath =
      !isFirstImprint &&
      !isRosterFamily &&
      !isLocalMachineOwner &&
      !isA2AAgent &&
      !isImessageGroup

    if (isDefaultIdentityPath && claimStore) {
      const claim: ExternalIdClaimInput = {
        externalId: {
          provider: this.params.provider,
          externalId: this.params.externalId,
          linkedAt: now,
          ...(this.params.tenantId !== undefined ? { tenantId: this.params.tenantId } : {}),
        },
        target: {
          kind: "create",
          record: {
            id: friend.id,
            name: friend.name,
          },
        },
      }
      const result = await claimStore.claimExternalId(claim)
      if (result.ok) return result.record

      const claimIdentity = `${this.params.provider}:${this.params.externalId}${this.params.tenantId ? `:${this.params.tenantId}` : ""}`
      if (result.status === "collision") {
        throw new Error(`friend resolution claim collision for ${claimIdentity} (existing friend ${result.existingFriendId})`)
      }
      throw new Error(`friend resolution claim target missing for ${claimIdentity}`)
    }

    // A record that didn't persist is never returned: the caller would act on a relationship that doesn't exist.
    try {
      await this.store.put(friend.id, friend)
    } catch (err) {
      emitNervesEvent({
        level: "error",
        event: "friends.persist_error",
        component: "friends",
        message: "failed to persist friend record",
        meta: { reason: err instanceof Error ? err.message : String(err) },
      })
      throw err
    }

    return friend
  }

  /** Bug C — whether the candidate is family via a key-verified account roster.
   * Reads the pinned roster + roster key from the injected RosterStore and reuses
   * `evaluateAccountMembership`. Returns false (no family) when no roster context is
   * wired, the roster/pin is absent, or membership is anything but
   * `family_same_account` (unverified / not-member / key-mismatch all stay false). */
  private async evaluateRosterFamily(): Promise<boolean> {
    const ctx = this.roster
    if (!ctx) return false
    const roster = await ctx.store.getRoster(ctx.accountId)
    const pin = await ctx.store.getPin(ctx.accountId)
    // The resolver grants family only against an ALREADY-pinned roster key (the pin
    // is established during explicit onboarding, never silently at resolve time).
    if (!roster || !pin) return false
    const result = await evaluateAccountMembership({
      roster,
      // The host authenticated the peer's control of this did upstream (see the
      // FriendResolverRosterContext.candidateDid precondition); wrap it as verified.
      candidate: verifiedCandidate(ctx.candidateDid),
      rosterKey: pin.rosterKey,
      store: ctx.store,
      ...(ctx.verifier !== undefined ? { verifier: ctx.verifier } : {}),
    })
    if (result.decision !== "family_same_account") return false
    emitNervesEvent({
      component: "friends",
      event: "friends.family_via_roster",
      message: "seated family via the account roster (same_account)",
      meta: { accountId: ctx.accountId, candidateDid: ctx.candidateDid },
    })
    return true
  }
}
