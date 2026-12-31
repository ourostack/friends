// FileMissionStore — filesystem adapter for MissionStore (brick 3).
// Stores each MissionRecord as one JSON file in a sibling `_missions/` collection
// next to the friends directory. Mirrors FileGrantStore's structure (mkdir on
// construct, one file per record, guarded reads, a `normalize` for round-trip
// discipline) so the three stores feel uniform.

import * as fs from "fs"
import * as fsPromises from "fs/promises"
import * as path from "path"
import { randomUUID } from "crypto"
import { emitNervesEvent } from "./observability"
import { isSafeRecordId } from "./util/safe-id"
import { withCleanUp } from "./util/with-clean-up"
import type { MissionStore } from "./mission-store"
import type { MissionRecord } from "./types"

/** A mission as it may appear ON DISK: any of its fields may be missing on a
 * malformed/legacy record. `normalize` fills the defaults and always emits a
 * complete MissionRecord. */
type RawMissionRecord = Partial<MissionRecord> & { id: string; missionKey: string }

const MISSION_STATUSES: ReadonlySet<string> = new Set<MissionRecord["status"]>([
  "active",
  "succeeded",
  "partial",
  "failed",
  "abandoned",
])

/** The sibling missions directory for a given friends directory:
 * `<friendsDir>/_missions`. The collection lives UNDER the friends dir (a
 * reserved `_`-prefixed subdir) so a single `--dir` still points the whole
 * substrate at one place. */
export function missionsDirFor(friendsDir: string): string {
  return path.join(friendsDir, "_missions")
}

export class FileMissionStore implements MissionStore {
  private readonly missionsPath: string

  constructor(missionsPath: string) {
    this.missionsPath = missionsPath
    fs.mkdirSync(missionsPath, { recursive: true })
    emitNervesEvent({
      component: "friends",
      event: "friends.mission_store_init",
      message: "file mission store initialized",
      meta: {},
    })
  }

  async get(id: string): Promise<MissionRecord | null> {
    // An id that would leave the missions directory names no mission.
    if (!isSafeRecordId(id)) return null
    const mission = await this.readJson(path.join(this.missionsPath, `${id}.json`), id)
    return mission ? this.normalize(mission) : null
  }

  async put(id: string, mission: MissionRecord): Promise<void> {
    if (!isSafeRecordId(id) || mission.id !== id) throw new Error("mission id is invalid")
    const target = path.join(this.missionsPath, `${id}.json`)
    const tempPath = `${target}.${randomUUID()}.tmp`
    await withCleanUp(async () => {
      await fsPromises.writeFile(tempPath, JSON.stringify(this.normalize(mission), null, 2), {
        encoding: "utf-8",
        mode: 0o600,
        flag: "wx",
      })
      await fsPromises.rename(tempPath, target)
    }, () => fsPromises.rm(tempPath, { force: true }))
  }

  async delete(id: string): Promise<void> {
    if (!isSafeRecordId(id)) throw new Error("mission id is invalid")
    try {
      await fsPromises.unlink(path.join(this.missionsPath, `${id}.json`))
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return
      throw err
    }
  }

  async findByMissionKey(missionKey: string): Promise<MissionRecord | null> {
    const all = await this.listAll()
    return all.find((m) => m.missionKey === missionKey) ?? null
  }

  async listAll(): Promise<MissionRecord[]> {
    let entries: string[]
    try {
      entries = await fsPromises.readdir(this.missionsPath)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }

    const missions: MissionRecord[] = []
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue
      const expectedId = entry.slice(0, -".json".length)
      if (!isSafeRecordId(expectedId)) {
        throw new Error(`corrupt mission file ${entry}: invalid mission id`)
      }
      const raw = await this.readJson(path.join(this.missionsPath, entry), expectedId)
      /* v8 ignore next -- defensive: only hit if a mission file is unlinked between readdir and readFile @preserve */
      if (!raw) continue
      missions.push(this.normalize(raw))
    }
    return missions
  }

  private normalize(raw: RawMissionRecord): MissionRecord {
    return {
      id: raw.id,
      missionKey: raw.missionKey,
      title: typeof raw.title === "string" ? raw.title : raw.missionKey,
      status: typeof raw.status === "string" && MISSION_STATUSES.has(raw.status) ? raw.status : "active",
      participants: Array.isArray(raw.participants) ? raw.participants : [],
      outcomes: Array.isArray(raw.outcomes) ? raw.outcomes : [],
      learnings: raw.learnings && typeof raw.learnings === "object" ? raw.learnings : {},
      ...(raw.importedLearnings && typeof raw.importedLearnings === "object" ? { importedLearnings: raw.importedLearnings } : {}),
      // The coordination sub-object (brick 5) passes through like importedLearnings:
      // present iff the record carries one, so a legacy mission with no coordination
      // round-trips unchanged (absent ⇒ unclaimed).
      ...(raw.coordination && typeof raw.coordination === "object" ? { coordination: raw.coordination } : {}),
      // The delegation/result namespaces (gap-1 + gap-2, p11 inc2) pass through the same
      // way: present iff the record carries one, so a legacy mission round-trips unchanged
      // (absent ⇒ none). Without these, a FILE-backed store would silently drop them,
      // breaking the result-return correlation (which reads first-party `delegations`).
      ...(raw.delegations && typeof raw.delegations === "object" ? { delegations: raw.delegations } : {}),
      ...(raw.importedDelegations && typeof raw.importedDelegations === "object" ? { importedDelegations: raw.importedDelegations } : {}),
      ...(raw.results && typeof raw.results === "object" ? { results: raw.results } : {}),
      ...(raw.importedResults && typeof raw.importedResults === "object" ? { importedResults: raw.importedResults } : {}),
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      schemaVersion: typeof raw.schemaVersion === "number" ? raw.schemaVersion : 1,
    }
  }

  private async readJson(filePath: string, expectedId: string): Promise<RawMissionRecord | null> {
    let raw: string
    try {
      raw = await fsPromises.readFile(filePath, "utf-8")
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
    const fileName = path.basename(filePath)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`corrupt mission file ${fileName}: invalid JSON`)
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`corrupt mission file ${fileName}: expected a JSON object`)
    }
    const record = parsed as Record<string, unknown>
    if (
      typeof record.id !== "string" ||
      !isSafeRecordId(record.id) ||
      record.id !== expectedId ||
      typeof record.missionKey !== "string" ||
      record.missionKey.trim() === ""
    ) {
      throw new Error(`corrupt mission file ${fileName}: missing or mismatched id/missionKey`)
    }
    return parsed as RawMissionRecord
  }
}
