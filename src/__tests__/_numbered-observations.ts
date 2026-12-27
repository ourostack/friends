// Observation ids that count, so a test can name what it said: o1, o2.
import type { Observation } from "../living/types"

export const observationId = (_from: string, _event: unknown, observations: readonly Observation[]) =>
  `o${Math.max(0, ...observations.map((o) => Number(o.id.slice(1)))) + 1}`
