// Retry helper for read-modify-write callers of a compare-and-set friend store.
//
// A mutation reads the record, computes the new one and writes it with the generation it read. If another writer got
// in between, the store throws StaleRecordError; the whole read-modify-write runs again against the fresh record, so
// a token-count write can never undo a concurrent trust downgrade or grant revocation.
import { StaleRecordError } from "./store"

export const MAX_CAS_ATTEMPTS = 8

export async function retryOnStale<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      if (!(error instanceof StaleRecordError) || attempt >= MAX_CAS_ATTEMPTS) throw error
    }
  }
}
