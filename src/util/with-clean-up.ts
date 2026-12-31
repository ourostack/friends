/** Runs `cleanUp` after `work`, whether or not `work` failed. When both fail, the error is `work`'s: it says what went wrong first. */
export async function withCleanUp<T>(work: () => Promise<T>, cleanUp: () => Promise<void>): Promise<T> {
  let result: T
  try {
    result = await work()
  } catch (error: unknown) {
    await cleanUp().catch(() => undefined)
    throw error
  }
  await cleanUp()
  return result
}
