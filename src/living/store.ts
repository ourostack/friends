// Where rooms, impressions, rhythms and the dream rhythm are kept. `LivingStore` is the seam a harness can implement
// with its own storage; `FileLivingStore` keeps them beside the friend records, under the same directory: `_rooms/` (one
// file per room), `_impressions/` (one per person or room), `_rhythms/` (two per person) and `_living/`. Each `.jsonl`
// has one record a line, so git can sync it between two copies of one agent (join.ts).
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as fsPromises from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import type { CountLine, ImpressionLine, RoomLine, StateLine, StoredRoom } from "./join"
import { addedTo, blankCount, changedImpressions, changedRoom, forgottenIds, joinCounts, joinImpressions, joinRoom, joinState, parseLines, renderLines, roomLines, shortHash, totalCount } from "./join"
import type { Impression, LivingState, PersonRhythm, RoomLog, Subject } from "./types"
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

const fileName = (key: string) => `${shortHash(key, 32)}.jsonl`

/** Where older versions kept the same thing. Its records move over the first time it is read. */
const olderFile = (file: string) => file.replace(/\.jsonl$/, ".json")

const LINE_FILES = ["_rooms", "_impressions", "_rhythms", "_living"].map((dir) => `${dir}/*.jsonl merge=union`)

/** What older versions kept with someone's zone: the counts, now beside it, and hours nothing uses any more. */
const MOVED = /^(utcHourCounts|(quiet|active)Hours)/

type Total = ReturnType<typeof totalCount>
type OlderRhythm = Partial<PersonRhythm>

export class FileLivingStore implements LivingStore {
  private readonly roomsDir: string
  private readonly impressionsDir: string
  private readonly statePath: string
  private readonly rhythmsDir: string
  /** Names this copy's own count of messages. */
  private readonly copy: string
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(friendsDir: string) {
    this.roomsDir = path.join(friendsDir, "_rooms")
    this.impressionsDir = path.join(friendsDir, "_impressions")
    this.statePath = path.join(friendsDir, "_living", "state.jsonl")
    this.rhythmsDir = path.join(friendsDir, "_rhythms")
    fs.mkdirSync(this.rhythmsDir, { recursive: true })
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true })
    fs.mkdirSync(this.roomsDir, { recursive: true })
    fs.mkdirSync(this.impressionsDir, { recursive: true })
    this.copy = shortHash(`${os.hostname()} ${fs.realpathSync(friendsDir)}`)
    keepBothSides(path.join(friendsDir, ".gitattributes"))
  }

  getRoom(id: string): Promise<RoomLog | null> {
    return this.room(path.join(this.roomsDir, fileName(id)))
  }

  async listRooms(): Promise<RoomLog[]> {
    const rooms = await Promise.all((await this.files(this.roomsDir)).map((file) => this.room(file)))
    return rooms.filter((room) => room !== null)
  }

  updateRoom(id: string, change: (room: RoomLog | null) => RoomLog | null): Promise<RoomLog | null> {
    const file = path.join(this.roomsDir, fileName(id))
    return this.serial(file, async () => {
      const stored = await this.loadRoom(file)
      const next = change(stored?.room ?? null)
      if (next === null) return stored?.room ?? null
      const lines = roomLines(changedRoom(stored, next, new Date().toISOString()))
      await this.write(file, renderLines(lines))
      return joinRoom(lines)!.room
    })
  }

  getImpressions(subject: Subject): Promise<Impression[]> {
    return this.impressions(path.join(this.impressionsDir, fileName(subjectKey(subject))))
  }

  async listImpressions(): Promise<Impression[]> {
    return (await Promise.all((await this.files(this.impressionsDir)).map((file) => this.impressions(file)))).flat()
  }

  updateImpressions(subject: Subject, change: (impressions: Impression[]) => Impression[]): Promise<Impression[]> {
    const file = path.join(this.impressionsDir, fileName(subjectKey(subject)))
    return this.serial(file, async () => {
      const { impressions, forgotten } = await this.loadImpressions(file)
      const next = change(impressions)
      const lines = changedImpressions(impressions, next, forgotten, new Date().toISOString())
      if (lines.length > 0) await this.write(file, renderLines(lines))
      return joinImpressions(lines).impressions
    })
  }

  getState(): Promise<LivingState> {
    return this.serial(this.statePath, async () => (await this.loadState()).state)
  }

  putState(state: LivingState): Promise<void> {
    return this.serial(this.statePath, async () => {
      const { every } = await this.loadState()
      const { dreamEveryHours, lastDreamAt } = state
      const lines: StateLine[] = [every?.dreamEveryHours === dreamEveryHours ? every : { dreamEveryHours, setAt: new Date().toISOString() }]
      if (lastDreamAt) lines.push({ lastDreamAt })
      await this.write(this.statePath, renderLines(lines))
    })
  }

  async getRhythm(friendId: string): Promise<PersonRhythm | null> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, async () => (await this.loadRhythm(file, friendId)).rhythm)
  }

  async updateRhythm(friendId: string, change: (rhythm: PersonRhythm | null) => PersonRhythm): Promise<PersonRhythm> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, async () => {
      const { rhythm, zone, counts, forgotten } = await this.loadRhythm(file, friendId)
      const next = change(rhythm)
      const before: Total = totalCount(counts)
      const { utcHourCounts, messages, activeDays, lastDay, lastSeenAt, ...said } = next
      // Begun after they were last forgotten, whatever this machine's clock says.
      const since = new Date(Math.max(Date.now(), forgotten ? Date.parse(forgotten) + 1 : 0)).toISOString()
      const own = counts.find((count) => count.copy === this.copy) ?? blankCount(this.copy, since)
      const after: Total = { utcHourCounts, messages, activeDays, ...(lastDay === undefined ? {} : { lastDay }), ...(lastSeenAt === undefined ? {} : { lastSeenAt }) }
      const lines: CountLine[] = [...(forgotten ? [{ forgotten }] : []), ...counts.filter((count) => count.copy !== this.copy), addedTo(own, before, after)]
      await this.write(file, renderLines(lines))
      // Written only when their zone changes, so two copies seldom both change it.
      const text = JSON.stringify(said, null, 2) + "\n"
      if (text !== JSON.stringify(zone, null, 2) + "\n") await this.write(olderFile(file), text)
      return next
    })
  }

  async deleteRhythm(friendId: string): Promise<void> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, async () => {
      if (!(await this.loadRhythm(file, friendId)).rhythm) return
      await this.write(file, renderLines([{ forgotten: new Date().toISOString() }]))
      await fsPromises.rm(olderFile(file), { force: true })
    })
  }

  /** Named by the friend id itself. Beside it, `<friendId>.json` has their zone, so a harness can read that without
   * asking friends. */
  private rhythmFile(friendId: string): string {
    if (!isSafeRecordId(friendId)) throw new Error(`friend id '${friendId}' cannot name a rhythm file`)
    return path.join(this.rhythmsDir, `${friendId}.jsonl`)
  }

  private room(file: string): Promise<RoomLog | null> {
    return this.serial(file, async () => (await this.loadRoom(file))?.room ?? null)
  }

  private loadRoom(file: string): Promise<StoredRoom | null> {
    return this.load<RoomLine, StoredRoom | null>(
      file,
      (older: RoomLog & { seq?: number; updatedAt?: string }) => {
        const { id, observations, seq: _seq, updatedAt: _updatedAt, ...head } = older
        return [{ room: id, ...head }, ...observations]
      },
      async (lines) => joinRoom(lines),
      (stored) => (stored ? roomLines(stored) : []),
    )
  }

  private impressions(file: string): Promise<Impression[]> {
    return this.serial(file, async () => (await this.loadImpressions(file)).impressions)
  }

  private loadImpressions(file: string): Promise<ReturnType<typeof joinImpressions>> {
    return this.load<ImpressionLine, ReturnType<typeof joinImpressions>>(
      file,
      (older: Impression[]) => older,
      async (lines) => {
        const { impressions, forgotten } = joinImpressions(lines)
        return { impressions: await this.withoutForgotten(impressions), forgotten }
      },
      ({ impressions, forgotten }) => [...impressions, ...forgotten],
    )
  }

  /** What was forgotten in a room on one copy can still be quoted by what another copy came to think meanwhile. */
  private async withoutForgotten(impressions: Impression[]): Promise<Impression[]> {
    const rooms = new Set(impressions.flatMap((item) => item.evidence.map((e) => e.room)))
    const gone = new Set<string>()
    for (const room of rooms) {
      const text = (await this.text(path.join(this.roomsDir, fileName(room)))) ?? ""
      for (const id of forgottenIds(text)) gone.add(`${room}\u0000${id}`)
    }
    const quoted = (item: Impression) => item.evidence.filter((e) => !gone.has(`${e.room}\u0000${e.observationId}`))
    return impressions.map((item) => (quoted(item).length < item.evidence.length ? { ...item, evidence: quoted(item) } : item))
  }

  private loadState(): Promise<ReturnType<typeof joinState>> {
    return this.load<StateLine, ReturnType<typeof joinState>>(
      this.statePath,
      ({ dreamEveryHours, lastDreamAt }: LivingState) => [{ dreamEveryHours, setAt: "" }, ...(lastDreamAt ? [{ lastDreamAt }] : [])],
      async (lines) => joinState(lines),
      ({ every, state: { lastDreamAt } }) => [...(every ? [every] : []), ...(lastDreamAt ? [{ lastDreamAt }] : [])],
    )
  }

  /** Someone's zone from `<friendId>.json`, and every copy's count from beside it. Older versions kept both in the one. */
  private async loadRhythm(file: string, friendId: string): Promise<{ rhythm: PersonRhythm | null; zone: OlderRhythm | null } & ReturnType<typeof joinCounts>> {
    const zoneFile = olderFile(file)
    const text = await this.text(zoneFile)
    const older = text === null ? null : this.parsed(zoneFile, text, (t) => JSON.parse(t) as OlderRhythm)
    let zone = older
    const lines = this.parsed(file, (await this.text(file)) ?? "", (t) => parseLines<CountLine>(t))
    if (older && Object.keys(older).some((key) => MOVED.test(key))) {
      const { utcHourCounts, messages = 0, activeDays = 0, lastDay, lastSeenAt, updatedAt: _updatedAt, ...said } = older
      const whole = Array.isArray(utcHourCounts) && utcHourCounts.length === 24
      lines.push({ ...blankCount("before", ""), ...(whole ? { utcHourCounts } : {}), messages, activeDays, ...(lastDay === undefined ? {} : { lastDay }), ...(lastSeenAt === undefined ? {} : { lastSeenAt }) })
      await this.write(file, renderLines(lines))
      zone = Object.fromEntries(Object.entries(said).filter(([key]) => !MOVED.test(key)))
      await this.write(zoneFile, JSON.stringify(zone, null, 2) + "\n")
    }
    const { counts, forgotten } = joinCounts(lines)
    const rhythm = zone || counts.length > 0 ? { schemaVersion: 1 as const, friendId, ...zone, ...totalCount(counts) } : null
    return { rhythm, zone, counts, ...(forgotten ? { forgotten } : {}) }
  }

  /** Read a file, join what git left of both sides, and tidy it when that changed anything, so a reader that knows
   * nothing of this finds one of each record and nothing forgotten. */
  private async load<Line, Value>(file: string, fromOlder: (older: never) => Line[], join: (lines: Line[]) => Promise<Value>, linesOf: (value: Value) => Line[]): Promise<Value> {
    const [text, older] = [await this.text(file), await this.text(olderFile(file))]
    const lines = this.parsed(file, text ?? "", (t) => parseLines<Line>(t))
    if (older !== null) lines.push(...this.parsed(olderFile(file), older, (t) => fromOlder(JSON.parse(t) as never)))
    const value = await join(lines)
    const tidy = renderLines(linesOf(value))
    if (lines.length > 0 && tidy !== text) await this.write(file, tidy)
    if (older !== null) await fsPromises.rm(olderFile(file), { force: true })
    return value
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(work, work)
    this.queues.set(key, run.catch(() => undefined))
    return run
  }

  private async text(file: string): Promise<string | null> {
    try {
      return await fsPromises.readFile(file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  }

  private parsed<T>(file: string, text: string, parse: (text: string) => T): T {
    try {
      return parse(text)
    } catch (error) {
      throw new Error(`could not read ${file}: ${(error as Error).message}`)
    }
  }

  /** Every record file of a folder, those only an older version has written among them. */
  private async files(dir: string): Promise<string[]> {
    const names = (await fsPromises.readdir(dir)).filter((name) => /\.jsonl?$/.test(name)).map((name) => name.replace(/\.json$/, ".jsonl"))
    return [...new Set(names)].sort().map((name) => path.join(dir, name))
  }

  private async write(file: string, text: string): Promise<void> {
    // Write beside the target and rename over it, so a reader sees the old file or the new one, never a torn one.
    const temp = `${file}.${randomUUID()}.tmp`
    await fsPromises.writeFile(temp, text, "utf8")
    await fsPromises.rename(temp, file)
  }
}

/** Has git keep both sides' lines of the files above when it merges two copies. */
function keepBothSides(file: string): void {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  const missing = LINE_FILES.filter((line) => !text.split("\n").includes(line))
  if (missing.length > 0) fs.writeFileSync(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`)
}
