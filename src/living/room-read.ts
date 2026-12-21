// Reading a room's log: who a message was to, what feedback it carried, whose turn it is, and the room's tempo.
// All of it is computed from timestamps and addressing, never sent by the harness and never from a model.
import type { FeedbackSignal, Observation } from "./types"
import { AGENT } from "./types"

const FEEDBACK: readonly [FeedbackSignal, RegExp][] = [
  ["thanks", /\b(ty|tysm|thx|thanks|thank you|appreciate it)\b/i],
  ["calm_down", /\b(chill|calm down|relax|too much|slow down|easy there)\b/i],
  ["style_request", /\b(no|less|fewer|stop with the|without) emojis?\b|\b(shorter|too long|more concise|stop (doing|saying|using)|don'?t (do|say|use))\b/i],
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

function answers(later: Observation, earlier: Observation, log: readonly Observation[]): boolean {
  return target(later, log) === earlier
}

export interface AgentLanding {
  /** Of the agent's recent messages, how many got a reply or a reaction. */
  answered: number
  /** How many were passed over: others kept talking (three messages or more) and nobody answered or reacted. */
  ignored: number
  /** Median seconds from an agent message to the first reply, when there was one. */
  medianReplySeconds?: number
  reactions: string[]
}

/** How the agent's last `window` messages landed. */
export function agentLanding(log: readonly Observation[], window = 10): AgentLanding {
  const mine = log.filter((o) => o.type === "message" && o.from === AGENT).slice(-window)
  let answered = 0
  let ignored = 0
  const latencies: number[] = []
  const reactions: string[] = []
  for (const message of mine) {
    const after = log.slice(log.indexOf(message) + 1)
    const responses = after.filter((o) => o.from !== AGENT && answers(o, message, log))
    const reply = responses.find((o) => o.type === "message")
    reactions.push(...responses.filter((o) => o.type === "reaction").map((o) => o.reaction!))
    if (responses.length > 0) answered += 1
    else if (after.filter((o) => o.type === "message" && o.from !== AGENT).length >= 3) ignored += 1
    if (reply) latencies.push((Date.parse(reply.at) - Date.parse(message.at)) / 1000)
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
  lastActivityAt?: string
  quietForSeconds?: number
}

export function tempo(log: readonly Observation[], now: Date): Tempo {
  const messages = log.filter((o) => o.type === "message")
  const since = (ms: number) => messages.filter((o) => now.getTime() - Date.parse(o.at) <= ms).length
  const recent = messages.slice(-20)
  const last = log[log.length - 1]
  return {
    messagesLastHour: since(60 * 60 * 1000),
    messagesLastDay: since(24 * 60 * 60 * 1000),
    agentShare: { agent: recent.filter((o) => o.from === AGENT).length, of: recent.length },
    ...(last ? { lastActivityAt: last.at, quietForSeconds: Math.max(0, Math.round((now.getTime() - Date.parse(last.at)) / 1000)) } : {}),
  }
}

export interface Turn {
  lastSpeaker?: string
  /** Who the latest message was addressed to. */
  addressedTo: string[]
  toYou: boolean
  /** Messages to the agent since it last spoke or chose silence. */
  waitingOnYou: Observation[]
  yourTurn: boolean
}

export function turn(log: readonly Observation[], selfName?: string): Turn {
  const messages = log.filter((o) => o.type === "message")
  const last = messages[messages.length - 1]
  const lastOwn = [...log].reverse().find((o) => o.from === AGENT && (o.type === "message" || o.type === "rest"))
  const sinceOwn = lastOwn ? log.slice(log.indexOf(lastOwn) + 1) : log
  const waitingOnYou = sinceOwn.filter((o) => o.type === "message" && o.from !== AGENT && isToAgent(o, log, selfName))
  const toYou = last !== undefined && last.from !== AGENT && isToAgent(last, log, selfName)
  const replied = last ? target(last, log) : undefined
  const addressedTo = last?.to ?? (replied ? [replied.from] : [])
  return {
    ...(last ? { lastSpeaker: last.from } : {}),
    addressedTo: toYou && !addressedTo.includes(AGENT) ? [...addressedTo, AGENT] : addressedTo,
    toYou,
    waitingOnYou,
    yourTurn: waitingOnYou.length > 0,
  }
}
