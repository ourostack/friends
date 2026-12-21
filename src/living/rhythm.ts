// The dreaming rhythm: how often the deep pass is due. friends keeps the rhythm; the harness's own scheduler runs it.
import type { LivingState } from "./types"

/** Hours for an `every` value such as `6h`, `1d`, `90m` or `off` (0); null when it isn't one. */
export function parseEvery(every: string): number | null {
  const value = every.trim().toLowerCase()
  if (value === "off") return 0
  const match = /^(\d+(?:\.\d+)?)\s*(m|h|d)$/.exec(value)
  if (!match) return null
  const amount = Number(match[1])
  const hours = match[2] === "m" ? amount / 60 : match[2] === "h" ? amount : amount * 24
  return hours > 0 ? hours : null
}

export function describeEvery(hours: number): string {
  if (hours === 0) return "off"
  if (hours % 24 === 0) return `${hours / 24}d`
  if (hours >= 1 && Number.isInteger(hours)) return `${hours}h`
  return `${Math.round(hours * 60)}m`
}

export function nextDreamAt(state: LivingState): string | undefined {
  if (state.dreamEveryHours === 0) return undefined
  if (!state.lastDreamAt) return new Date(0).toISOString()
  return new Date(Date.parse(state.lastDreamAt) + state.dreamEveryHours * 60 * 60 * 1000).toISOString()
}

export function dreamDue(state: LivingState, now: Date): boolean {
  const next = nextDreamAt(state)
  return next !== undefined && Date.parse(next) <= now.getTime()
}
