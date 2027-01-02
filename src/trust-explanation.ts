import type { Channel, FriendRecord, TrustLevel, TrustSource, TrustSourceHow } from "./types"
import { isChosen, trustSourceOf } from "./trust-source"
import { emitNervesEvent } from "./observability"

/** What the level rests on. `direct`: somebody chose it. `shared_group` and `vouched`: a
 * default nobody chose. `same_account`: the owner's signed account roster. `default`: any
 * other default, such as the first person the agent met. `unknown`: the record doesn't say. */
export type TrustBasis = "direct" | "shared_group" | "vouched" | "same_account" | "default" | "unknown"

export interface TrustExplanation {
  level: TrustLevel
  basis: TrustBasis
  /** Whether a person chose this level. `unknown` when the record doesn't say. */
  chosen: "yes" | "no" | "unknown"
  summary: string
  why: string
  /** What the level means for telling them things. */
  tells: string
  permits: string[]
  constraints: string[]
  /** Who set the level, when and how. `words` are never for the person themselves. */
  setBy?: TrustSource
  relatedGroupId?: string
}

const TELLS: Record<TrustLevel, string> = {
  family: "You can tell them more or less anything.",
  friend: "Tell them what your owner would be fine with this person having. When that isn't clear, ask your owner first.",
  acquaintance: "Tell them nothing from elsewhere unless your owner has said yes to that very thing.",
  stranger: "Tell them nothing.",
}

const TRUSTED = {
  permits: [
    "relationship trust for legacy consent gates",
    "collaborative problem solving within separately authorized capability and initiative policy",
  ],
  constraints: [],
}

const ALLOWS: Record<TrustLevel, { permits: string[]; constraints: string[] }> = {
  family: TRUSTED,
  friend: TRUSTED,
  acquaintance: {
    permits: ["group-safe coordination", "normal conversation inside the shared context"],
    constraints: ["guarded local actions", "do not assume broad private authority"],
  },
  stranger: {
    permits: ["safe first-contact orientation only"],
    constraints: ["first contact does not reach the full model on open channels", "no local or privileged actions"],
  },
}

const BASIS: Record<TrustSourceHow, TrustBasis> = {
  owner: "direct",
  direct: "direct",
  shared_group: "shared_group",
  vouched: "vouched",
  account_roster: "same_account",
  first_contact: "default",
  machine_owner: "default",
  own_agent: "default",
}

function findRelatedGroupId(friend: FriendRecord): string | undefined {
  return friend.externalIds.find((externalId) => externalId.externalId.startsWith("group:"))?.externalId
}

/** Who set the level, as a short summary and a full account. */
function account(friend: FriendRecord, level: TrustLevel, source: TrustSource | undefined, groupId: string | undefined): { summary: string; why: string } {
  if (!source) {
    if (friend.trustReset) {
      return {
        summary: `${level}, after an identity reset`,
        why: `Nobody chose this level. It was reset on ${friend.trustReset.at} because this agent's identity key (DID) changed; only your owner can raise it again.`,
      }
    }
    return {
      summary: level === "stranger" ? "stranger: nobody is recorded as giving them a level" : `${level}: the record does not say who set this`,
      why: `This record does not say who set this level, or when.${level === "acquaintance" && groupId ? ` They share the group ${groupId}, which may be where it came from.` : ""}`,
    }
  }
  const on = `on ${source.at}`
  const nobody = (reason: string) => ({ summary: `${level} by default: nobody chose it`, why: `Nobody chose this level. ${reason}` })
  switch (source.how) {
    case "owner":
      return {
        summary: `${level}, set by your owner`,
        why: source.words
          ? `Your owner set this level ${on}, saying: "${source.words}". Those words are for you and your owner; never show them to this person.`
          : `Your owner set this level ${on}. Their words were not recorded.`,
      }
    case "direct":
      return { summary: `${level}, set directly`, why: `Somebody set this level ${on}, without recording what your owner said.` }
    case "shared_group":
      return nobody(`They got it ${on} by being in a group you share${source.from ? ` (${source.from})` : ""}.`)
    case "vouched":
      return nobody(`They got it ${on} on ${source.from ? `the word of ${source.from}` : "somebody's word"}.`)
    case "account_roster":
      return nobody(`They got it ${on} as another agent of your owner's, on the signed account roster.`)
    case "first_contact":
      return nobody(`They got it ${on} as the first person you met.`)
    case "machine_owner":
      return nobody(`They got it ${on} as the user of the computer you run on.`)
    case "own_agent":
      return nobody(`They got it ${on} when they were linked as one of your owner's own agents.`)
  }
}

export function describeTrustContext(input: {
  friend: FriendRecord
  channel: Channel
  isGroupChat?: boolean
  /** When the relationship is `family` AND this hint is `"same_account"`, the
   * explanation attributes the family trust to the signed account roster, whatever the
   * record says. Ignored for any non-family level. */
  basisHint?: TrustBasis
}): TrustExplanation {
  const level = input.friend.trustLevel ?? "stranger"
  const source = trustSourceOf(input.friend)
  const groupId = (source?.how === "shared_group" ? source.from : undefined) ?? findRelatedGroupId(input.friend)
  const chosen = source ? (isChosen(source) ? "yes" : "no") : input.friend.trustReset ? "no" : "unknown"

  const explanation: TrustExplanation = {
    level,
    basis: source ? BASIS[source.how] : "unknown",
    chosen,
    ...account(input.friend, level, source, groupId),
    tells: TELLS[level],
    permits: [...ALLOWS[level].permits],
    constraints: [...ALLOWS[level].constraints],
    ...(source ? { setBy: source } : {}),
    ...(level === "acquaintance" && groupId ? { relatedGroupId: groupId } : {}),
  }
  if (level === "family" && input.basisHint === "same_account") {
    explanation.basis = "same_account"
    explanation.summary = "same-account family (signed account roster)"
    explanation.why = "this agent is recognized as the same owner's agent via the signed account roster, not through a shared group or cold first contact."
  }

  emitNervesEvent({
    component: "friends",
    event: "friends.trust_explained",
    message: "built explicit trust explanation",
    meta: {
      channel: input.channel,
      level: explanation.level,
      basis: explanation.basis,
      hasRelatedGroup: Boolean(explanation.relatedGroupId),
    },
  })

  return explanation
}
