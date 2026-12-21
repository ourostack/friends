// How impressions live like memories. friends owns this math; a model only ever proposes that something is new,
// confirms an impression or contradicts one, and these functions decide what that does to its strength.
//
// - Time fades an impression: strength halves every half-life since it was last confirmed.
// - Something a person said outright starts strong and fades slowly; an inference starts tentative and fades fast.
// - Each confirmation strengthens it and lengthens its half-life, so repeated things last.
// - An inference nobody has confirmed stays tentative, however often the model re-proposes it.
// - Contradiction weakens it: an inference sharply, a stated thing a little.
import type { Impression, ImpressionBasis, StrengthBand } from "./types"

const DAY_MS = 24 * 60 * 60 * 1000

export const LIVING_MATH = Object.freeze({
  startStrength: Object.freeze({ stated: 0.9, inferred: 0.3 }),
  halfLifeDays: Object.freeze({ stated: 180, inferred: 21 }),
  /** Each confirmation adds this share of the base half-life. */
  halfLifeGrowthPerConfirmation: 0.5,
  /** Confirmation closes this share of the gap to full strength. */
  confirmGain: Object.freeze({ stated: 0.5, inferred: 0.25 }),
  /** Contradiction multiplies strength by this. */
  contradictKeep: Object.freeze({ stated: 0.8, inferred: 0.4 }),
  strong: 0.7,
  likely: 0.4,
  /** Below this an impression has faded; dreaming lets it go. */
  faded: 0.05,
})

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

export function halfLifeDays(basis: ImpressionBasis, confirmations: number): number {
  return LIVING_MATH.halfLifeDays[basis] * (1 + LIVING_MATH.halfLifeGrowthPerConfirmation * confirmations)
}

/** Strength at `now`: the stored strength faded by the time since it was last confirmed. */
export function strengthAt(impression: Pick<Impression, "strength" | "basis" | "confirmations" | "lastConfirmedAt">, now: Date): number {
  const elapsedDays = Math.max(0, now.getTime() - Date.parse(impression.lastConfirmedAt)) / DAY_MS
  return clamp01(impression.strength * 2 ** (-elapsedDays / halfLifeDays(impression.basis, impression.confirmations)))
}

export function bandOf(strength: number): StrengthBand {
  if (strength >= LIVING_MATH.strong) return "strong"
  if (strength >= LIVING_MATH.likely) return "likely"
  if (strength >= LIVING_MATH.faded) return "faint"
  return "faded"
}

export function startStrength(basis: ImpressionBasis): number {
  return LIVING_MATH.startStrength[basis]
}

/** The impression after it is confirmed at `now` (by evidence of the given basis). Stated evidence turns an
 * inference into a stated impression. */
export function confirm<T extends Impression>(impression: T, by: ImpressionBasis, now: Date): T {
  const basis: ImpressionBasis = by === "stated" ? "stated" : impression.basis
  const current = strengthAt(impression, now)
  const confirmations = impression.confirmations + 1
  const strength = clamp01(current + (1 - current) * LIVING_MATH.confirmGain[by])
  return { ...impression, basis, confirmations, strength, lastConfirmedAt: now.toISOString() }
}

/** The impression after it is contradicted at `now`. Its clock keeps running from its last confirmation. */
export function contradict<T extends Impression>(impression: T, now: Date): T {
  const current = strengthAt(impression, now)
  const faded = current * LIVING_MATH.contradictKeep[impression.basis]
  // Store the strength back at the last-confirmed time, so strengthAt(now) reads the contradicted value.
  const elapsedDays = Math.max(0, now.getTime() - Date.parse(impression.lastConfirmedAt)) / DAY_MS
  const stored = clamp01(faded * 2 ** (elapsedDays / halfLifeDays(impression.basis, impression.confirmations)))
  return { ...impression, strength: stored, contradictions: (impression.contradictions ?? 0) + 1, lastContradictedAt: now.toISOString() }
}
