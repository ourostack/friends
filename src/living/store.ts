// Where rooms, impressions and the dream rhythm are kept. `LivingStore` is the seam a harness can implement with its
// own storage; `FileLivingStore` keeps them beside the friend records, under the same directory:
// `_rooms/` (one file per room), `_impressions/` (one file per person or room) and `_living/state.json`.
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as fsPromises from "node:fs/promises"
import * as path from "node:path"

import type { Impression, LivingState, PersonRhythm, RoomLog, Subject } from "./types"
import { DEFAULT_DREAM_EVERY_HOURS } from "./types"
import { isSafeRecordId } from "../util/safe-id"

export interface LivingStore {
  getRoom(id: string): Promise<RoomLog | null>
  listRooms(): Promise<RoomLog[]>
  /** Read, change and write one room as one step. Returning null leaves it unchanged. */
  updateRoom(id: string, change: (room: RoomLog | null) => RoomLog | null): Promise<RoomLog | null>
  getImpressions(subject: Subject): Promise<Impression[]>
  listImpressions(): Promise<Impression[]>
  /** Read, change and write one subject's impressions as one step. An empty list removes them. */
  updateImpressions(subject: Subject, change: (impressions: Impression[]) => Impression[]): Promise<Impression[]>
  getState(): Promise<LivingState>
  putState(state: LivingState): Promise<void>
  getRhythm(friendId: string): Promise<PersonRhythm | null>
  /** Read, change and write one person's rhythm as one step. */
  updateRhythm(friendId: string, change: (rhythm: PersonRhythm | null) => PersonRhythm): Promise<PersonRhythm>
  deleteRhythm(friendId: string): Promise<void>
}

export function subjectKey(subject: Subject): string {
  return "person" in subject ? `person:${subject.person}` : `room:${subject.room}`
}

function fileName(key: string): string {
  return `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`
}

export class FileLivingStore implements LivingStore {
  private readonly roomsDir: string
  private readonly impressionsDir: string
  private readonly statePath: string
  private readonly rhythmsDir: string
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(friendsDir: string) {
    this.roomsDir = path.join(friendsDir, "_rooms")
    this.impressionsDir = path.join(friendsDir, "_impressions")
    this.statePath = path.join(friendsDir, "_living", "state.json")
    this.rhythmsDir = path.join(friendsDir, "_rhythms")
    fs.mkdirSync(this.rhythmsDir, { recursive: true })
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true })
    fs.mkdirSync(this.roomsDir, { recursive: true })
    fs.mkdirSync(this.impressionsDir, { recursive: true })
  }

  getRoom(id: string): Promise<RoomLog | null> {
    return this.read<RoomLog>(path.join(this.roomsDir, fileName(id)))
  }

  listRooms(): Promise<RoomLog[]> {
    return this.readAll<RoomLog>(this.roomsDir)
  }

  updateRoom(id: string, change: (room: RoomLog | null) => RoomLog | null): Promise<RoomLog | null> {
    const file = path.join(this.roomsDir, fileName(id))
    return this.serial(file, async () => {
      const current = await this.read<RoomLog>(file)
      const next = change(current)
      if (next === null) return current
      await this.write(file, next)
      return next
    })
  }

  async getImpressions(subject: Subject): Promise<Impression[]> {
    return (await this.read<Impression[]>(path.join(this.impressionsDir, fileName(subjectKey(subject))))) ?? []
  }

  async listImpressions(): Promise<Impression[]> {
    return (await this.readAll<Impression[]>(this.impressionsDir)).flat()
  }

  updateImpressions(subject: Subject, change: (impressions: Impression[]) => Impression[]): Promise<Impression[]> {
    const file = path.join(this.impressionsDir, fileName(subjectKey(subject)))
    return this.serial(file, async () => {
      const next = change((await this.read<Impression[]>(file)) ?? [])
      if (next.length === 0) await fsPromises.rm(file, { force: true })
      else await this.write(file, next)
      return next
    })
  }

  async getState(): Promise<LivingState> {
    return (await this.read<LivingState>(this.statePath)) ?? { dreamEveryHours: DEFAULT_DREAM_EVERY_HOURS }
  }

  putState(state: LivingState): Promise<void> {
    return this.serial(this.statePath, () => this.write(this.statePath, state))
  }

  async getRhythm(friendId: string): Promise<PersonRhythm | null> {
    return completeRhythm(await this.read<PersonRhythm>(this.rhythmFile(friendId)))
  }

  async updateRhythm(friendId: string, change: (rhythm: PersonRhythm | null) => PersonRhythm): Promise<PersonRhythm> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, async () => {
      const next = change(completeRhythm(await this.read<PersonRhythm>(file)))
      await this.write(file, next)
      return next
    })
  }

  async deleteRhythm(friendId: string): Promise<void> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, () => fsPromises.rm(file, { force: true }))
  }

  /** Named by the friend id itself, so a harness can read a person's rhythm without asking friends. */
  private rhythmFile(friendId: string): string {
    if (!isSafeRecordId(friendId)) throw new Error(`friend id '${friendId}' cannot name a rhythm file`)
    return path.join(this.rhythmsDir, `${friendId}.json`)
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(work, work)
    this.queues.set(key, run.catch(() => undefined))
    return run
  }

  private async read<T>(file: string): Promise<T | null> {
    try {
      return JSON.parse(await fsPromises.readFile(file, "utf8")) as T
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw new Error(`could not read ${file}: ${(error as Error).message}`)
    }
  }

  private async readAll<T>(dir: string): Promise<T[]> {
    const names = (await fsPromises.readdir(dir)).filter((name) => name.endsWith(".json")).sort()
    const all = await Promise.all(names.map((name) => this.read<T>(path.join(dir, name))))
    return all.filter((value): value is Awaited<T> => value !== null)
  }

  private async write(file: string, value: unknown): Promise<void> {
    // Write beside the target and rename over it, so a reader sees the old file or the new one, never a torn one.
    const temp = `${file}.${randomUUID()}.tmp`
    await fsPromises.writeFile(temp, JSON.stringify(value, null, 2) + "\n", "utf8")
    await fsPromises.rename(temp, file)
  }
}

/** A rhythm another writer saved with only a zone (no activity yet) reads as one with no activity counted. The quiet and
 * active hours older versions kept are dropped, so the next write clears them. */
function completeRhythm(rhythm: PersonRhythm | null): PersonRhythm | null {
  if (!rhythm) return null
  const kept = Object.fromEntries(Object.entries(rhythm).filter(([key]) => !/^(quiet|active)Hours/.test(key))) as unknown as PersonRhythm
  const counts = Array.isArray(rhythm.utcHourCounts) && rhythm.utcHourCounts.length === 24 ? rhythm.utcHourCounts : new Array<number>(24).fill(0)
  return { ...kept, utcHourCounts: counts, messages: rhythm.messages ?? 0, activeDays: rhythm.activeDays ?? 0 }
}
