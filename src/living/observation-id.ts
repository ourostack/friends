// An id for an observation that two copies of one agent can't both give to different ones: they share a room through
// git, so a count of its own would. A message the harness names gets the same id on both, so both hearing it is one.
import { randomBytes } from "node:crypto"

import { shortHash } from "./join"
import type { Observation, PartyRef } from "./types"

export function observationId(from: PartyRef, event: { type: string; messageId?: string; text?: string }, observations: readonly Observation[]): string {
  if (event.type === "message" && event.messageId) return `m${shortHash(JSON.stringify([from, event.messageId, event.text]))}`
  const last = Math.max(0, ...observations.map((o) => Number(/^o(\d+)/.exec(o.id)?.[1] ?? 0)))
  return `o${last + 1}-${randomBytes(4).toString("hex")}`
}
