// Where rooms, impressions, rhythms and the dream rhythm are kept. `LivingStore` is the seam a harness can implement
// with its own storage; `FileLivingStore` keeps them beside the friend records, under the same directory: `_rooms/` (one
// file per room), `_impressions/` (one per person or room), `_rhythms/` (two per person) and `_living/`. Each `.jsonl`
// has one record a line, so git can sync it between two copies of one agent (join.ts).
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as fsPromises from "node:fs/promises"
import * as path from "node:path"

import type { ImpressionLine, RhythmLine, RoomLine, StateLine, StoredRhythm, StoredRoom, Total, Wiped, Zone } from "./join"
import { addedTo, blankCount, changedImpressions, changedRoom, citedId, hadOtherWording, joinImpressions, joinRhythm, joinRoom, joinState, joinWiped, olderRoom, parseLines, renderLines, rhythmLines, roomLines, shortHash, subjectKey, totalCount } from "./join"
import type { Impression, LivingState, PersonRhythm, RoomLog, Subject } from "./types"
import { isSafeRecordId } from "../util/safe-id"

export { subjectKey }

type ChangeImpressions = (impressions: Impression[], hadOtherWording?: (item: Impression) => boolean) => Impression[]

export interface LivingStore {
  getRoom(id: string): Promise<RoomLog | null>
  listRooms(): Promise<RoomLog[]>
  /** Read, change and write one room as one step. Returning null leaves it unchanged. */
  updateRoom(id: string, change: (room: RoomLog | null) => RoomLog | null): Promise<RoomLog | null>
  getImpressions(subject: Subject): Promise<Impression[]>
  listImpressions(): Promise<Impression[]>
  /** Read, change and write one subject's impressions as one step. An empty list removes them. What went was forgotten;
   * with `why` "let go", reflection only let it fade, so another copy that has heard more since can keep it.
   * Stores that sync copies can tell the callback if a competing wording has already gone. */
  updateImpressions(subject: Subject, change: ChangeImpressions, why?: "let go"): Promise<Impression[]>
  getState(): Promise<LivingState>
  putState(state: LivingState): Promise<void>
  getRhythm(friendId: string): Promise<PersonRhythm | null>
  /** Read, change and write one person's rhythm as one step. */
  updateRhythm(friendId: string, change: (rhythm: PersonRhythm | null) => PersonRhythm): Promise<PersonRhythm>
  deleteRhythm(friendId: string): Promise<void>
  /** For a store that several copies of an agent share: what was just forgotten, so it also goes where another copy still
   * has it. Everything about someone or a room up to `at` (`keepsLimits`: but not limits others set about them), or
   * some of a room's observations, which may have left the log already. */
  noteForgotten?(what: { about: Subject; at: string; keepsLimits: boolean } | { room: string; observations: string[] }): Promise<void>
}

const fileName = (key: string) => `${shortHash(key, 32)}.jsonl`

/** Where older versions kept the same thing. Its records move over the first time it is read. */
const olderFile = (file: string) => file.replace(/\.jsonl$/, ".json")

const ATTRIBUTES = ["_rooms/*.jsonl", "_impressions/*.jsonl", "_rhythms/*.jsonl", "_rhythms/*.json", "_living/*.jsonl"].map((files) => `${files} text eol=lf merge=union`)

/** What older versions kept with someone's zone: the counts, now beside it, and hours nothing uses any more. */
const MOVED = /^(utcHourCounts|messages|activeDays|lastDay|lastSeenAt|(quiet|active)Hours.*)$/

/** Work on a file waits for the work before it, from any store of this process. */
const queues = new Map<string, Promise<unknown>>()
const editKeys = new WeakMap<LivingStore, string>()

function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(work, work)
  const done = run.catch(() => undefined).then(() => {
    if (queues.get(key) === done) queues.delete(key)
  })
  queues.set(key, done)
  return run
}

/** A room's correction and forgetting must finish together with their evidence and tombstones. */
export function withLivingEdit<T>(living: LivingStore, subject: Subject, work: () => Promise<T>): Promise<T> {
  if ("person" in subject) return work()
  let key = editKeys.get(living)
  if (!key) editKeys.set(living, key = randomUUID())
  return serial(`edit:${key}:${subject.room}`, work)
}

/** Each room's log, read once for everything that quotes it. */
type Rooms = Map<string, Promise<StoredRoom | null>>
type Impressions = ReturnType<typeof joinImpressions>
type State = ReturnType<typeof joinState>

export class FileLivingStore implements LivingStore {
  private readonly roomsDir: string
  private readonly impressionsDir: string
  private readonly statePath: string
  private readonly wipedPath: string
  private readonly rhythmsDir: string
  /** Names this copy of the agent: a clone or a copy of the folder, on this Mac or another, has a name of its own. */
  private readonly copy: string
  private moved?: Promise<unknown>

  constructor(friendsDir: string) {
    const dir = path.resolve(friendsDir)
    this.roomsDir = path.join(dir, "_rooms")
    this.impressionsDir = path.join(dir, "_impressions")
    this.statePath = path.join(dir, "_living", "state.jsonl")
    this.wipedPath = path.join(dir, "_living", "forgotten.jsonl")
    this.rhythmsDir = path.join(dir, "_rhythms")
    for (const folder of [this.rhythmsDir, path.dirname(this.statePath), this.roomsDir, this.impressionsDir]) fs.mkdirSync(folder, { recursive: true })
    const { ino, birthtimeMs } = fs.statSync(dir)
    const real = fs.realpathSync(dir)
    editKeys.set(this, real)
    this.copy = shortHash(`${real} ${ino} ${birthtimeMs}`)
    keepBothSides(path.join(dir, ".gitattributes"))
  }

  async getRoom(id: string): Promise<RoomLog | null> {
    return (await this.room(this.roomFile(id)))?.room ?? null
  }

  async listRooms(): Promise<RoomLog[]> {
    const rooms = await Promise.all((await this.files(this.roomsDir)).map((file) => this.room(file)))
    return rooms.flatMap((stored) => stored?.room ?? [])
  }

  async updateRoom(id: string, change: (room: RoomLog | null) => RoomLog | null): Promise<RoomLog | null> {
    await (this.moved ??= this.moveOlder())
    const file = this.roomFile(id)
    return this.serial(file, async () => {
      const stored = await this.loadRoom(file)
      const next = change(stored?.room ?? null)
      if (next === null) return stored?.room ?? null
      const changed = joinRoom(roomLines(changedRoom(stored, next, new Date().toISOString(), this.copy, await this.wiped())))!
      await this.write(file, renderLines(roomLines(changed)))
      return changed.room
    })
  }

  getImpressions(subject: Subject): Promise<Impression[]> {
    return this.impressions(this.impressionsFile(subject), new Map())
  }

  async listImpressions(): Promise<Impression[]> {
    const rooms: Rooms = new Map()
    return (await Promise.all((await this.files(this.impressionsDir)).map((file) => this.impressions(file, rooms)))).flat()
  }

  updateImpressions(subject: Subject, change: ChangeImpressions, why?: "let go"): Promise<Impression[]> {
    const file = this.impressionsFile(subject)
    return this.serial(file, async () => {
      const { impressions, gone } = await this.loadImpressions(file, new Map())
      const next = change(impressions, (item) => hadOtherWording(item, gone))
      const changed = joinImpressions(changedImpressions(impressions, next, gone, new Date().toISOString(), why === "let go", await this.wiped()))
      const lines = [...changed.impressions, ...changed.gone]
      if (lines.length > 0) await this.write(file, renderLines(lines))
      return changed.impressions
    })
  }

  getState(): Promise<LivingState> {
    return this.serial(this.statePath, async () => (await this.loadState()).state)
  }

  putState({ dreamEveryHours, lastDreamAt }: LivingState): Promise<void> {
    return this.serial(this.statePath, async () => {
      const { every, state } = await this.loadState()
      const lines: StateLine[] = lastDreamAt ? [{ lastDreamAt }] : []
      // Only a rhythm someone chose is written, not the one a dream carries along, so one copy's default never replaces
      // what was set on the other.
      if (dreamEveryHours !== state.dreamEveryHours || lastDreamAt === state.lastDreamAt) lines.unshift({ dreamEveryHours, setAt: new Date().toISOString() })
      else if (every) lines.unshift(every)
      await this.write(this.statePath, renderLines(lines))
    })
  }

  async getRhythm(friendId: string): Promise<PersonRhythm | null> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, async () => rhythmOf(friendId, await this.loadRhythm(file, friendId)))
  }

  async updateRhythm(friendId: string, change: (rhythm: PersonRhythm | null) => PersonRhythm): Promise<PersonRhythm> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, async () => {
      const stored = await this.loadRhythm(file, friendId)
      const { counts, zone, forgotten } = stored
      const next = change(rhythmOf(friendId, stored))
      const { utcHourCounts, messages, activeDays, lastDay, lastSeenAt } = next
      const after: Total = { utcHourCounts, messages, activeDays, ...(lastDay === undefined ? {} : { lastDay }), ...(lastSeenAt === undefined ? {} : { lastSeenAt }) }
      const own = counts.find((count) => count.copy === this.copy) ?? blankCount(this.copy, following(new Date().toISOString(), forgotten))
      const changed: StoredRhythm = {
        counts: [...counts.filter((count) => count.copy !== this.copy), addedTo(own, totalCount(counts), after)],
        ...(sameZone(next, zone) ? { zone } : { zone: { ...zoneFields(next), setAt: following(next.updatedAt, zone?.setAt, forgotten) } }),
        ...(forgotten ? { forgotten } : {}),
      }
      await this.writeRhythm(file, friendId, changed)
      return next
    })
  }

  async deleteRhythm(friendId: string): Promise<void> {
    const file = this.rhythmFile(friendId)
    return this.serial(file, async () => {
      const { counts, zone, forgotten } = await this.loadRhythm(file, friendId)
      if (counts.length === 0 && !zone) return
      const last = [zone?.setAt, ...counts.map((count) => count.since)].filter((at) => at !== undefined).sort().at(-1)
      await this.writeRhythm(file, friendId, { counts: [], forgotten: following(new Date().toISOString(), last, forgotten) })
    })
  }

  async noteForgotten(what: { about: Subject; at: string; keepsLimits: boolean } | { room: string; observations: string[] }): Promise<void> {
    if ("about" in what) {
      const line: Wiped = { id: subjectKey(what.about), forgotten: what.at, ...(what.keepsLimits ? { keepsLimits: true as const } : {}) }
      return this.serial(this.wipedPath, async () => this.write(this.wipedPath, renderLines(joinWiped([...(await this.wiped()), line]))))
    }
    const file = this.roomFile(what.room)
    return this.serial(file, async () => {
      const stored = await this.loadRoom(file)
      if (!stored) return
      const known = new Set(stored.forgotten.map((line) => line.id))
      const more = what.observations.filter((id) => !known.has(id)).map((id) => ({ id, forgotten: new Date().toISOString() }))
      if (more.length > 0) await this.write(file, renderLines(roomLines(joinRoom([...roomLines(stored), ...more])!)))
    })
  }

  /** Moves over all that older versions kept, so that no file of theirs stays behind for git to stop on. One that can't be
   * read says so when it is asked for. */
  private async moveOlder(): Promise<unknown> {
    const older = async (dir: string) => (await fsPromises.readdir(dir)).filter((name) => name.endsWith(".json")).map((name) => path.join(dir, `${name}l`))
    const rhythms = (await older(this.rhythmsDir)).map((file) => path.basename(file, ".jsonl")).filter(isSafeRecordId)
    return Promise.allSettled([
      ...(await older(this.roomsDir)).map((file) => this.room(file)),
      ...(await older(this.impressionsDir)).map((file) => this.impressions(file, new Map())),
      ...rhythms.map((id) => this.getRhythm(id)),
      this.getState(),
    ])
  }

  private readonly roomFile = (id: string) => path.join(this.roomsDir, fileName(id))
  private readonly impressionsFile = (subject: Subject) => path.join(this.impressionsDir, fileName(subjectKey(subject)))

  /** Named by the friend id itself. Beside it, `<friendId>.json` has their zone, so a harness can read or set that
   * without asking friends. */
  private rhythmFile(friendId: string): string {
    if (!isSafeRecordId(friendId)) throw new Error(`friend id '${friendId}' cannot name a rhythm file`)
    return path.join(this.rhythmsDir, `${friendId}.jsonl`)
  }

  private room(file: string): Promise<StoredRoom | null> {
    return this.serial(file, () => this.loadRoom(file))
  }

  private loadRoom(file: string): Promise<StoredRoom | null> {
    return this.load<RoomLine, StoredRoom | null>(file, async (older) => olderRoom(older as RoomLog), async (lines) => joinRoom(lines, await this.wiped()), (stored) => (stored ? roomLines(stored) : []))
  }

  private impressions(file: string, rooms: Rooms): Promise<Impression[]> {
    return this.serial(file, async () => (await this.loadImpressions(file, rooms)).impressions)
  }

  private loadImpressions(file: string, rooms: Rooms): Promise<Impressions> {
    const roomOf = (id: string) => {
      if (!rooms.has(id)) rooms.set(id, this.room(this.roomFile(id)))
      return rooms.get(id)!
    }
    const citing = (item: Impression, change: (evidence: Impression["evidence"][number], room: StoredRoom | null) => Impression["evidence"]) =>
      Promise.all(item.evidence.map(async (e) => change(e, await roomOf(e.room)))).then((evidence) => ({ ...item, evidence: evidence.flat() }))
    return this.load<ImpressionLine, Impressions>(
      file,
      (older) => Promise.all((older as Impression[]).map((item) => citing(item, (e, room) => [{ ...e, observationId: citedId(e, room) }]))),
      async (lines) => {
        const { impressions, gone } = joinImpressions(lines, await this.wiped())
        // What was forgotten in a room on one copy can still be quoted by what another copy came to think meanwhile.
        const forgotten = (id: string, room: StoredRoom | null) => room?.forgotten.some((line) => line.id === id)
        return { impressions: await Promise.all(impressions.map((item) => citing(item, (e, room) => (forgotten(e.observationId, room) ? [] : [e])))), gone }
      },
      ({ impressions, gone }) => [...impressions, ...gone],
    )
  }

  private loadState(): Promise<State> {
    return this.load<StateLine, State>(
      this.statePath,
      async (older) => {
        const { dreamEveryHours, lastDreamAt } = older as LivingState
        return [{ dreamEveryHours, setAt: "" }, ...(lastDreamAt ? [{ lastDreamAt }] : [])]
      },
      async (lines) => joinState(lines),
      ({ every, state: { lastDreamAt } }) => [...(every ? [every] : []), ...(lastDreamAt ? [{ lastDreamAt }] : [])],
    )
  }

  private async wiped(): Promise<Wiped[]> {
    return joinWiped(this.parsed(this.wipedPath, (await this.text(this.wipedPath)) ?? "", (text) => parseLines<Wiped>(text)))
  }

  /** Every copy's count and their zone. A zone a harness set in `<friendId>.json` counts too, and so does all that older
   * versions kept there. */
  private async loadRhythm(file: string, friendId: string): Promise<StoredRhythm> {
    const [text, beside] = [await this.text(file), await this.text(olderFile(file))]
    const lines = this.parsed(file, text ?? "", (t) => parseLines<RhythmLine>(t))
    const found = readRhythm(beside ?? "{}")
    const setAt = Date.parse(found.updatedAt ?? "") ? new Date(found.updatedAt!).toISOString() : ""
    // One of the same time is friends' own, which git may have mixed with another.
    if (found.timeZone && !lines.some((line) => "setAt" in line && line.setAt === setAt)) lines.push({ ...zoneFields(found), setAt })
    if (Object.keys(found).some((key) => MOVED.test(key))) {
      const { utcHourCounts, messages = 0, activeDays = 0, lastDay, lastSeenAt } = found
      const whole = Array.isArray(utcHourCounts) && utcHourCounts.length === 24
      lines.push({ ...blankCount("before", ""), ...(whole ? { utcHourCounts } : {}), messages, activeDays, ...(lastDay === undefined ? {} : { lastDay }), ...(lastSeenAt === undefined ? {} : { lastSeenAt }) })
    }
    const wiped = (await this.wiped()).filter((line) => line.id === `person:${friendId}`).map((line) => line.forgotten).sort().at(-1)
    const stored = joinRhythm(lines, wiped)
    if (lines.length > 0) await this.writeRhythm(file, friendId, stored)
    return stored
  }

  /** Written only where something changed. */
  private async writeRhythm(file: string, friendId: string, stored: StoredRhythm): Promise<void> {
    const beside = await this.text(olderFile(file))
    const text = renderRhythm(friendId, readRhythm(beside ?? "{}"), stored.zone)
    if (renderLines(rhythmLines(stored)) !== (await this.text(file))) await this.write(file, renderLines(rhythmLines(stored)))
    if (text !== beside && (stored.zone || beside !== null)) await this.write(olderFile(file), text)
  }

  /** Read a file, join what git left of both sides, and tidy it when that changed anything, so a reader that knows
   * nothing of this finds one of each record and nothing forgotten. */
  private async load<Line, Value>(file: string, fromOlder: (older: unknown) => Promise<Line[]>, join: (lines: Line[]) => Promise<Value>, linesOf: (value: Value) => Line[]): Promise<Value> {
    const [text, older] = [await this.text(file), await this.text(olderFile(file))]
    const lines = this.parsed(file, text ?? "", (t) => parseLines<Line>(t))
    if (older !== null) lines.push(...(await fromOlder(this.parsed(olderFile(file), older, (t) => JSON.parse(t) as unknown))))
    const value = await join(lines)
    const tidy = renderLines(linesOf(value))
    // Left for the next read when another process changed it meanwhile.
    if (lines.length > 0 && tidy !== text && (await this.text(file)) === text) await this.write(file, tidy)
    if (older !== null) await fsPromises.rm(olderFile(file), { force: true })
    return value
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    return serial(key, work)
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

/** `at`, or just after the latest of the others when this machine's clock is behind them. */
function following(at: string, ...others: (string | undefined)[]): string {
  const last = others.filter((other) => other !== undefined).sort().at(-1)
  return last !== undefined && at <= last ? new Date((Date.parse(last) || 0) + 1).toISOString() : at
}

const zoneFields = ({ timeZone, timeZoneBasis, timeZoneSource }: Partial<PersonRhythm>) => ({
  ...(timeZone ? { timeZone } : {}),
  ...(timeZoneBasis ? { timeZoneBasis } : {}),
  ...(timeZoneSource ? { timeZoneSource } : {}),
})
const sameZone = (a: Partial<PersonRhythm>, b: Zone | undefined) => JSON.stringify(zoneFields(a)) === JSON.stringify(zoneFields(b ?? {}))

function rhythmOf(friendId: string, { counts, zone }: StoredRhythm): PersonRhythm | null {
  if (counts.length === 0 && !zone) return null
  const total = totalCount(counts)
  return { schemaVersion: 1, friendId, ...zoneFields(zone ?? {}), ...total, updatedAt: [zone?.setAt ?? "", total.lastSeenAt ?? ""].sort()[1] }
}

/** Someone's `<friendId>.json`. Git keeps both sides' lines here too, and when that leaves no valid JSON (a harness wrote
 * it another way) the last of each text value is what counts, as in JSON that repeats a key. */
function readRhythm(text: string): Partial<PersonRhythm> {
  try {
    return JSON.parse(text) as Partial<PersonRhythm>
  } catch {
    return Object.fromEntries([...text.matchAll(/"(timeZone|timeZoneBasis|timeZoneSource|updatedAt)": *"([^"]*)"/g)].map(([, key, value]) => [key, value]))
  }
}

/** Their zone, and whatever else a harness keeps there, a value a line in the order of the keys. That is how Ouro writes
 * it, and the last line never changes, so both sides' lines are still JSON. */
function renderRhythm(friendId: string, found: Partial<PersonRhythm>, zone: Zone | undefined): string {
  const others = Object.entries(found).filter(([key]) => !MOVED.test(key) && !/^(timeZone.*|updatedAt)$/.test(key))
  const all = { ...Object.fromEntries(others), schemaVersion: 1, friendId, ...(zone ? { ...zoneFields(zone), updatedAt: zone.setAt } : {}), zEnd: true }
  return `${JSON.stringify(Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`
}

/** Has git keep both sides' lines of the files above when it merges two copies. */
function keepBothSides(file: string): void {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  const missing = ATTRIBUTES.filter((line) => !text.split(/\r?\n/).includes(line))
  if (missing.length > 0) fs.writeFileSync(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`)
}
