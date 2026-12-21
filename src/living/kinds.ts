// Which impressions are about where people are and who they are to each other, rather than what you think of them.
const WHERE_KINDS: ReadonlySet<string> = new Set(["whereabouts", "relation", "limit"])

/** Whether an impression kind belongs to where people are and who they are to each other, not to what you think of them. */
export function isWhereKind(kind: string): boolean {
  return WHERE_KINDS.has(kind)
}
