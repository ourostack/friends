// FileRoomGrantStore — filesystem adapter for RoomGrantStore.
// Stores each ScopedRoomGrant as one atomically written JSON file in
// `<friendsDir>/_room_grants/`, matching FileGrantStore's layout and safety rules.

import * as fs from "fs"
import * as fsPromises from "fs/promises"
import * as path from "path"
import { randomUUID } from "crypto"

import { emitNervesEvent } from "./observability"
import type { RoomGrantStore } from "./room-grant-store"
import {
  normalizeRoomParticipantRef,
  normalizeRoomScope,
  type RoomParticipantRef,
  type ScopedRoomGrant,
} from "./room-grants"
import { isIdentityProvider } from "./types"
import { isSafeRecordId } from "./util/safe-id"

/** Sibling directory `<friendsDir>/_room_grants` covered by a single `--dir`. */
export function roomGrantsDirFor(friendsDir: string): string {
  return path.join(friendsDir, "_room_grants")
}

function normalizeStoredRoomGrant(raw: Record<string, unknown>, id: string): ScopedRoomGrant | null {
  if (typeof raw.roomId !== "string" || typeof raw.grantedBy !== "string") return null
  const roomId = raw.roomId.trim()
  const grantedBy = raw.grantedBy.trim()
  if (roomId.length === 0 || grantedBy.length === 0) return null

  if (!Array.isArray(raw.scopes) || raw.scopes.length === 0) return null
  const scopeSet = new Set<string>()
  for (const item of raw.scopes) {
    if (typeof item !== "string") return null
    const norm = normalizeRoomScope(item)
    if (norm === null) return null
    scopeSet.add(norm)
  }

  const approvedParticipants: RoomParticipantRef[] = []
  const seenKeys = new Set<string>()
  if (raw.approvedParticipants !== undefined) {
    if (!Array.isArray(raw.approvedParticipants)) return null
    for (const item of raw.approvedParticipants) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null
      const obj = item as Record<string, unknown>
      if (!isIdentityProvider(obj.provider) || typeof obj.externalId !== "string") return null
      if (obj.tenantId !== undefined && obj.tenantId !== null && typeof obj.tenantId !== "string") return null
      const norm = normalizeRoomParticipantRef({
        provider: obj.provider,
        externalId: obj.externalId,
        ...(typeof obj.tenantId === "string" ? { tenantId: obj.tenantId } : {}),
      })
      if (!norm) return null
      const key = `${norm.provider}:${norm.externalId}:${norm.tenantId ?? ""}`
      if (!seenKeys.has(key)) {
        seenKeys.add(key)
        approvedParticipants.push(norm)
      }
    }
  }

  const grantedAt = typeof raw.grantedAt === "string" ? raw.grantedAt : new Date().toISOString()
  const expiresAt = raw.expiresAt
  const revokedAt = raw.revokedAt
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : ""

  return {
    id,
    roomId,
    scopes: Array.from(scopeSet).sort(),
    approvedParticipants,
    grantedBy,
    grantedAt,
    ...(expiresAt !== undefined
      ? { expiresAt: typeof expiresAt === "string" ? expiresAt : JSON.stringify(expiresAt) }
      : {}),
    ...(revokedAt !== undefined ? { revokedAt: String(revokedAt) } : {}),
    ...(reason.length > 0 ? { reason } : {}),
  }
}

export class FileRoomGrantStore implements RoomGrantStore {
  private readonly dirPath: string

  constructor(dirPath: string) {
    this.dirPath = dirPath
    fs.mkdirSync(dirPath, { recursive: true })
    emitNervesEvent({
      component: "friends",
      event: "friends.room_grant_store_init",
      message: "file room grant store initialized",
      meta: {},
    })
  }

  async get(id: string): Promise<ScopedRoomGrant | null> {
    if (!isSafeRecordId(id)) return null
    const raw = await this.readJson(path.join(this.dirPath, `${id}.json`))
    return raw ? normalizeStoredRoomGrant(raw, id) : null
  }

  async put(id: string, grant: ScopedRoomGrant): Promise<void> {
    if (!isSafeRecordId(id)) throw new Error("room grant id is invalid")
    const normalized = normalizeStoredRoomGrant(grant as unknown as Record<string, unknown>, id)
    if (!normalized) throw new Error("room grant is invalid")
    const target = path.join(this.dirPath, `${id}.json`)
    const tempPath = `${target}.${randomUUID()}.tmp`
    try {
      await fsPromises.writeFile(tempPath, JSON.stringify(normalized, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
        flag: "wx",
      })
      await fsPromises.rename(tempPath, target)
    } finally {
      await fsPromises.rm(tempPath, { force: true })
    }
  }

  async delete(id: string): Promise<void> {
    if (!isSafeRecordId(id)) throw new Error("room grant id is invalid")
    try {
      await fsPromises.unlink(path.join(this.dirPath, `${id}.json`))
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return
      throw err
    }
  }

  async listAll(): Promise<ScopedRoomGrant[]> {
    let entries: string[]
    try {
      entries = await fsPromises.readdir(this.dirPath)
    } catch {
      /* v8 ignore next -- defensive: dir is mkdir'd in constructor; unreachable via API @preserve */
      return []
    }
    entries.sort()
    const grants: ScopedRoomGrant[] = []
    for (const entry of entries) {
      const id = entry.slice(0, -".json".length)
      if (!entry.endsWith(".json") || !isSafeRecordId(id)) continue
      const raw = await this.readJson(path.join(this.dirPath, entry))
      if (!raw) continue
      const grant = normalizeStoredRoomGrant(raw, id)
      if (grant) grants.push(grant)
    }
    return grants
  }

  private async readJson(filePath: string): Promise<Record<string, unknown> | null> {
    try {
      const text = await fsPromises.readFile(filePath, "utf-8")
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
      return parsed as Record<string, unknown>
    } catch {
      return null
    }
  }
}
