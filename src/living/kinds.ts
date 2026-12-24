// Which impressions are about where people are and who they are to each other, rather than what you think of them.
const WHERE_KINDS: ReadonlySet<string> = new Set(["whereabouts", "relation", "limit"])

/** Whether an impression kind belongs to where people are and who they are to each other, not to what you think of them. */
export function isWhereKind(kind: string): boolean {
  return WHERE_KINDS.has(kind)
}

/** Whether a limit is secret, as a model or a tool call says it; anything but a plain true or false isn't known. */
export function secretOf(value: unknown): boolean | undefined {
  return ({ true: true, false: false } as Record<string, boolean | undefined>)[String(value)]
}

/** Said of a later day ("leaving Friday"), setting off is a plan, not a departure. */
const LATER = String.raw`(?![^,;.]*\b(?:tomorrow|next|weekend|days|weeks|(?:mon|tue|wed|thu|fri|sat|sun)(?:\w*day)?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d+|\d+(?:st|nd|rd|th))\b)`
/** Words for setting off, being under way, or a place people only pass through. */
const TRANSIT = new RegExp(
  String.raw`\b(?:airport|airside|past security|(?<!(?:fire|police|power|space|gas) )station|(?:at|to) (?:the |my |his |her |their )?gate|gate [a-z]?\d+|boarding(?! school)|boarded|take-?off|taking off|taxiing|layover|in transit|in the air|(?:mid|in)[- ]?flight|en route|(?:on|in) (?:the|my|his|her|their|our|a|an) (?:way|road(?! trip)|plane|flight|train|bus|ferry|taxi|cab|uber|lyft)|just left|(?:leaving|departing|flying|heading|headed|setting off|about to leave|driving (?:to|home|back|off))${LATER})\b`,
  "i",
)

/** Whether a whereabouts describes a departure or a place in transit, told by its words. */
export function isTransit(item: { kind?: string; text?: string }): boolean {
  return item.kind === "whereabouts" && TRANSIT.test(item.text ?? "")
}
