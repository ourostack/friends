// Token accumulation helper.
// Tracks cumulative token usage per friend across turns.
// Called from both CLI and Teams adapters after each agent turn.

import { retryOnStale } from "./record-update"
import { AlreadyCounted } from "./store"
import { emitNervesEvent } from "./observability"
import type { FriendStore } from "./store"

// In the harness, UsageData lives in `mind/context`. It's inlined here (with the
// same field shape) to keep the package self-contained.
export interface UsageData {
  /** Supply the same id on retries and on copies reporting the same turn. */
  usageId?: string
  input_tokens: number
  output_tokens: number
  reasoning_tokens: number
  total_tokens: number
}

/** Returns false for no output, a missing friend, or a turn the file store already counted. */
export async function accumulateFriendTokens(
  store: FriendStore,
  friendId: string,
  usage?: UsageData,
): Promise<boolean> {
  return retryOnStale(async () => {
    if (!usage?.output_tokens) return false

    const record = await store.get(friendId)
    if (!record) return false

    // Input includes the system prompt sent on every turn. Counting it would inflate the onboarding threshold.
    const totalTokens = (record.totalTokens ?? 0) + usage.output_tokens
    try {
      await store.put(record.id, { ...record, totalTokens, updatedAt: new Date().toISOString() }, {
        expectedGeneration: record.recordGeneration, usageId: usage.usageId,
      })
    } catch (error) {
      if (error instanceof AlreadyCounted) return false
      throw error
    }
    emitNervesEvent({
      component: "friends",
      event: "friends.tokens_accumulated",
      message: "tokens accumulated for friend",
      meta: { friendId, outputTokens: usage.output_tokens },
    })
    return true
  })
}
