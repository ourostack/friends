// Which impressions are about where people are and who they are to each other, rather than what you think of them.
import { QUOTE_LIMIT } from "./types"

/** An ending that fits beside the limit's quote; invalid values are left for the caller to report. */
export function endingOf(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : ""
  return text.length > 0 && text.length <= QUOTE_LIMIT ? text : undefined
}

const WHERE_KINDS: ReadonlySet<string> = new Set(["whereabouts", "relation", "limit"])

/** Whether an impression kind belongs to where people are and who they are to each other, not to what you think of them. */
export function isWhereKind(kind: string): boolean {
  return WHERE_KINDS.has(kind)
}

/** Whether a limit is secret, as a model or a tool call says it; anything but a plain true or false isn't known. */
export function secretOf(value: unknown): boolean | undefined {
  return ({ true: true, false: false } as Record<string, boolean | undefined>)[String(value)]
}

/** One form for a word and its plural. Only ever compared, never shown. */
const singular = (word: string) =>
  (word.length < 4 || word.endsWith("ss") || word === "news" ? word : word.replace(/(ch|sh|x|ss)es$/, "$1").replace(/s$/, "")).replace(/(ie|y)$/, "i")

/** The words of a topic or a text, so "Emails" and "e-mail" are one topic. */
export function topicWords(text: string): string[] {
  return (text.toLowerCase().replace(/\be-(?=\p{L})/gu, "e").match(/[\p{L}\p{N}]+/gu) ?? []).map(singular)
}

/** A topic as it is kept, or undefined when there are no words in it. */
export function topicOf(value: unknown): string | undefined {
  const topic = typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 80) : ""
  return topicWords(topic).length > 0 ? topic : undefined
}

/** Whether an impression is on a topic: its own topic has every word asked for, or what it says does. */
export function onTopic(item: { topic?: string; text: string }, topic: string): boolean {
  const wanted = topicWords(topic)
  return [item.topic ?? "", item.text].some((text) => {
    const words = new Set(topicWords(text))
    return wanted.every((word) => words.has(word))
  })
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
