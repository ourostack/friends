// Reading a room's log: who a message was to, what feedback it carried, whose turn it is, whether the agent should
// speak, and the room's tempo. All of it is computed from timestamps and addressing, never sent by the harness and never
// from a model. Whose turn it is follows conversation analysis (Sacks, Schegloff and Jefferson 1974; Lerner 2003): a
// message picks a next speaker (you, someone else) or leaves the floor open (the room); what was picked for you and not
// yet answered is owed; and when nobody picked you, you may speak only if you'd add something no one else will.
import type { FeedbackSignal, Observation, RoomKind } from "./types"
import { AGENT } from "./types"
import { toldAt } from "./unread"

const FEEDBACK: readonly [FeedbackSignal, RegExp][] = [
  ["thanks", /\b(ty|tysm|thx|thanks|thank you|appreciate it)\b/i],
  ["calm_down", /\b(chill|calm down|relax|too much|slow down|easy there)\b/i],
  ["style_request", /(^|[,.!?;:] *)(short|brief) (answers|messages|replies),? please\b|\b(no|less|fewer|stop with the|without) emojis?\b|\b(shorter|too long|more concise|stop (doing|saying|using)|don'?t (do|say|use))\b/i],
  ["correction", /^(no[,.!]|nope\b|actually\b|not quite\b|that'?s (wrong|not right|not true)|wrong\b)/i],
]

export function feedbackSignals(text: string): FeedbackSignal[] {
  return FEEDBACK.filter(([, pattern]) => pattern.test(text)).map(([signal]) => signal)
}

/** The observation a reply or reaction names, by observation id or the harness's message id. */
export function target(observation: Observation, log: readonly Observation[]): Observation | undefined {
  if (!observation.replyTo) return undefined
  return log.find((o) => o.id === observation.replyTo || o.messageId === observation.replyTo)
}

/** To the agent: addressed to it, or a reply to one of its messages. */
export function isToAgent(observation: Observation, log: readonly Observation[], selfName?: string): boolean {
  if (observation.to?.includes(AGENT)) return true
  if (target(observation, log)?.from === AGENT) return true
  if (selfName && observation.text) {
    const name = selfName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return new RegExp(`(^|[^\\p{L}\\p{N}])@?${name}([^\\p{L}\\p{N}]|$)`, "iu").test(observation.text)
  }
  return false
}

export interface AgentLanding {
  /** Of the agent's recent messages, how many got a reaction, a reply, or words to the agent. */
  answered: number
  /** How many were passed over: others kept talking (three messages or more) and nobody did any of that. */
  ignored: number
  /** Median seconds from the last of the agent's messages in a row to the first reply, when there was one. */
  medianReplySeconds?: number
  reactions: string[]
}

/**
 * What came back for one of the agent's messages. People send several in a row and rarely use a reply feature, so a reply
 * or reaction to any message of that run counts, and so do words to the agent ("thanks, Fern", or anything in a 1:1)
 * before it writes again.
 */
function responsesTo(message: Observation, log: readonly Observation[], selfName: string | undefined, kind: RoomKind): Observation[] {
  const messages = log.filter((o) => o.type === "message")
  let first = messages.indexOf(message)
  let end = first + 1
  while (messages[first - 1]?.from === AGENT) first -= 1
  while (messages[end]?.from === AGENT) end += 1
  const run = messages.slice(first, end)
  const next = messages.findIndex((o, i) => i > end && o.from === AGENT)
  const heard = messages.slice(end, next === -1 ? undefined : next)
  return log.filter((o) => {
    if (o.from === AGENT) return false
    const to = target(o, log)
    return to ? run.includes(to) : heard.includes(o) && addressing(o, log, selfName, kind) === "you"
  })
}

/** How the agent's last ten messages landed. */
export function agentLanding(log: readonly Observation[], selfName?: string, kind: RoomKind = "group"): AgentLanding {
  const mine = log.filter((o) => o.type === "message" && o.from === AGENT).slice(-10)
  let answered = 0
  let ignored = 0
  const latencies: number[] = []
  const reactions: string[] = []
  for (const message of mine) {
    const after = log.slice(log.indexOf(message) + 1)
    const responses = responsesTo(message, log, selfName, kind)
    const reply = responses.find((o) => o.type === "message")
    reactions.push(...responses.filter((o) => o.type === "reaction" && target(o, log) === message).map((o) => o.reaction!))
    if (responses.length > 0) answered += 1
    else if (after.filter((o) => o.type === "message" && o.from !== AGENT).length >= 3) ignored += 1
    // One wait for all it said in a row, so a long gap after three messages isn't three long gaps.
    const following = after.find((o) => o.type === "message")
    if (reply && following?.from !== AGENT) latencies.push((Date.parse(reply.at) - Date.parse(message.at)) / 1000)
  }
  latencies.sort((a, b) => a - b)
  return {
    answered,
    ignored,
    ...(latencies.length > 0 ? { medianReplySeconds: Math.round(latencies[Math.floor((latencies.length - 1) / 2)]) } : {}),
    reactions,
  }
}

export interface Tempo {
  messagesLastHour: number
  messagesLastDay: number
  /** The agent's messages among the last `of` messages. */
  agentShare: { agent: number; of: number }
  /** The agent's share of the room's earlier messages, once there are enough of them to say what is usual. */
  usualAgentShare?: number
  /** The recent share against the usual one. */
  share?: "usual" | "more" | "quieter"
  lastActivityAt?: string
  quietForSeconds?: number
}

const RECENT = 20

export function tempo(log: readonly Observation[], now: Date): Tempo {
  const messages = log.filter((o) => o.type === "message")
  const since = (ms: number) => messages.filter((o) => now.getTime() - Date.parse(o.at) <= ms).length
  const recent = messages.slice(-RECENT)
  const earlier = messages.slice(0, -RECENT)
  const last = log[log.length - 1]
  const agent = recent.filter((o) => o.from === AGENT).length
  const usual = earlier.length >= RECENT ? earlier.filter((o) => o.from === AGENT).length / earlier.length : undefined
  const share = recent.length > 0 ? agent / recent.length : 0
  return {
    messagesLastHour: since(60 * 60 * 1000),
    messagesLastDay: since(24 * 60 * 60 * 1000),
    agentShare: { agent, of: recent.length },
    ...(usual === undefined
      ? {}
      : {
          usualAgentShare: Math.round(usual * 100) / 100,
          share: share > usual * 1.5 && share - usual >= 0.1 ? "more" : share < usual * 0.5 && usual - share >= 0.1 ? "quieter" : "usual",
        }),
    ...(last ? { lastActivityAt: last.at, quietForSeconds: Math.max(0, Math.round((now.getTime() - Date.parse(last.at)) / 1000)) } : {}),
  }
}

/** Who a message picked to speak next: the agent, someone else, or nobody (the room). */
export type Addressing = "you" | "someone" | "room"

export function addressing(observation: Observation, log: readonly Observation[], selfName?: string, kind: RoomKind = "group"): Addressing {
  if (isToAgent(observation, log, selfName)) return "you"
  const replied = target(observation, log)
  if ((observation.to ?? []).length > 0 || replied) return "someone"
  if (kind === "direct" || followsUp(observation, log)) return "you"
  return "room"
}

/** A question straight after the agent spoke, aimed at nobody else, is a follow-up to it ("wait, what did you mean?"). */
function followsUp(observation: Observation, log: readonly Observation[]): boolean {
  if (!observation.text?.includes("?")) return false
  const before = log.slice(0, log.indexOf(observation)).filter((o) => o.type === "message")
  return before[before.length - 1]?.from === AGENT
}

/** Whether to speak, ready-made: answer what's owed, wait, hold back, or speak only with something no one else will say. */
export type Verdict =
  | { verdict: "answer" }
  | { verdict: "wait"; why: "you_spoke_last" | "you_rested" | "someone_else" }
  | { verdict: "hold_back"; why: "mid_exchange" | "saying_more_than_usual" | "going_unanswered"; between?: [string, string] }
  | { verdict: "may" }

export interface Turn {
  lastSpeaker?: string
  /** Who the latest message picked to speak next. */
  addressing?: Addressing
  /** Who the latest message was addressed to. */
  addressedTo: string[]
  /** Messages that picked the agent and that it hadn't read when it last spoke or chose silence, oldest first. */
  owed: Observation[]
  speak?: Verdict
}

const EXCHANGE = 10 * 60 * 1000

/** Two people trading the last three messages within ten minutes, without the agent, and not yet ten minutes ago. */
function midExchange(messages: readonly Observation[], now: Date): [string, string] | undefined {
  const [a, b, c] = messages.slice(-3)
  if (!c || [a, b, c].some((o) => o.from === AGENT)) return undefined
  if (a.from !== c.from || a.from === b.from || Date.parse(c.at) - Date.parse(a.at) > EXCHANGE || now.getTime() - Date.parse(c.at) > EXCHANGE) return undefined
  return [b.from, c.from]
}

export function turn(log: readonly Observation[], selfName?: string, kind: RoomKind = "group", now = new Date()): Turn {
  const messages = log.filter((o) => o.type === "message")
  const last = messages[messages.length - 1]
  if (!last) return { addressedTo: [], owed: [] }
  const own = log.filter((o) => o.from === AGENT && (o.type === "message" || o.type === "rest"))
  const lastOwn = own.at(-1)
  const named = new Set(own.map((mine) => target(mine, log)))
  const listed = new Set(own.flatMap((mine) => mine.read ?? []))
  const had = (o: Observation) => named.has(o) || listed.has(o.id) || (o.messageId !== undefined && listed.has(o.messageId))
  // From the latest back: one the agent wrote after, having been told of it before, is one it had read, unless what it
  // wrote lists what it had read. A message without an id of its own can't be listed, so it always goes by the order.
  const owed: Observation[] = []
  let read = ""
  let wrote = ""
  for (const o of [...log].reverse()) {
    if (o.from === AGENT && (o.type === "message" || o.type === "rest")) {
      if (toldAt(o) > wrote) wrote = toldAt(o)
      if (!o.read && toldAt(o) > read) read = toldAt(o)
    }
    if (o.type === "message" && o.from !== AGENT && toldAt(o) > (o.messageId ? read : wrote) && !had(o) && addressing(o, log, selfName, kind) === "you") owed.unshift(o)
  }
  const addressed = last.from === AGENT ? undefined : addressing(last, log, selfName, kind)
  const replied = target(last, log)
  const to = last.to ?? (replied ? [replied.from] : [])
  const pair = midExchange(messages, now)
  const share = tempo(log, now).share
  const speak: Verdict =
    owed.length > 0
      ? { verdict: "answer" }
      : last.from === AGENT
        ? { verdict: "wait", why: "you_spoke_last" }
        : lastOwn?.type === "rest" && log.indexOf(lastOwn) > log.indexOf(last)
          ? { verdict: "wait", why: "you_rested" }
        : addressed === "someone"
          ? { verdict: "wait", why: "someone_else" }
          : pair
            ? { verdict: "hold_back", why: "mid_exchange", between: pair }
            : share === "more"
              ? { verdict: "hold_back", why: "saying_more_than_usual" }
              : agentLanding(log, selfName, kind).ignored >= 2
                ? { verdict: "hold_back", why: "going_unanswered" }
                : { verdict: "may" }
  return {
    lastSpeaker: last.from,
    ...(addressed ? { addressing: addressed } : {}),
    addressedTo: addressed === "you" && !to.includes(AGENT) ? [...to, AGENT] : to,
    owed,
    speak,
  }
}
