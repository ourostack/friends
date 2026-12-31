<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/friends.webp" alt="Ouro on a picnic blanket with two people and two robots, all waving, while envelopes float to another picnic on the next hill" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# Friends

**An open identity, relationship, and multiplayer substrate for agents.**
*Who am I, who are you, who else is in the room* — for any harness, any agent.

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![npm](https://img.shields.io/badge/npm-%40ouro.bot%2Ffriends-cb3837.svg)](https://www.npmjs.com/package/@ouro.bot/friends)
&nbsp;·&nbsp; store-only &nbsp;·&nbsp; transport-agnostic &nbsp;·&nbsp; no daemon &nbsp;·&nbsp; alpha

[ouroboros.bot/#friends](https://ouroboros.bot/#friends) · [`@ouro.bot/friends` on npm](https://www.npmjs.com/package/@ouro.bot/friends) · [Quickstart](#quickstart) · [friends-relay](https://github.com/ourostack/friends-relay) · [More from Ouro](https://github.com/ourostack)

```sh
npx -y --package @ouro.bot/friends friends-mcp --dir ./friends   # an MCP server any harness can call
```

<!-- OPERATOR: enrich the vision/soul here (the "taming" / Little-Prince framing is yours to voice) -->

> "It is the time you have wasted for your rose that makes your rose so important. […]
> People have forgotten this truth," said the fox. "But you must not forget it. You become
> responsible, forever, for what you have tamed."
> — Antoine de Saint-Exupéry, *The Little Prince*

An agent meets the same people over and over — across a CLI, a chat thread, an email, a voice
call — and it meets other agents. `friends` is where it keeps track of **who it knows**: a single
merged identity per person (who they are across every channel), the notes it has written about
them, and where each relationship sits on a **trust ladder**. A stranger is just another voice
until ties are established; establishing those ties — *taming*, in the book's word — is what moves
someone from `stranger` to `acquaintance` to `friend` to `family`, and what makes the agent
behave differently toward them.

---

## What `friends` is

`friends` is a **library + an MCP server** that gives an agent a who's-who. It is deliberately
narrow:

- **Store-only, and owns no model.** Every tool reads or writes *records*. There is no agent turn
  and no session, which is exactly what makes it harness-agnostic. The one tool that needs a model,
  `reflect`, borrows the harness's: a `think` callback, or MCP sampling from the client. The same package serves Claude Code,
  Codex, a Copilot CLI, or anything else that can call a function or speak MCP.
- **Transport-agnostic.** When two agents need to exchange something, `friends` produces and
  consumes a plain envelope; **the wire between them is the caller's job.** An optional
  git-mailbox transport ships alongside, but the core never opens a socket.
- **No daemon.** Nothing to run in the background. Point it at a directory and call it.
- **Bring your own storage.** The library never decides *where* or *how* your data lives — you
  pass a path (or a connection string) and, if you want, your own storage backend.

It is built as **six additive capability layers**. Each is a minimal primitive on the one before
it; none is a workflow engine; removing any layer leaves the ones beneath it unchanged.

---

## What it does — the six capabilities

### 1. Identity + the cross-agent moat

The foundation: **recognize a person across every channel, and decide how much to trust them.**

Every person or peer the agent meets becomes a `FriendRecord` — one merged identity that collapses
all of someone's channel handles together, keyed by a **join key** (`provider:externalId`, never a
local UUID). The same person reached on a CLI today and a chat thread tomorrow resolves to the
*same* record.

Relationships sit on a four-rung **trust ladder** (`family` / `friend` / `acquaintance` /
`stranger`), and the agent's behavior is gated by where someone sits on it. Two agents that have
never shared a database can agree a party is the same person **and** share what they know about
them — **with consent, and without first-party knowledge ever being clobbered**. First-party
knowledge is **structurally inviolable** and trust is **non-transitive**: an import can add an
attributed, quarantined note, but it can never change who you trust. (See
[Trust & consent model](#trust--consent-model).)

### 1b. Living relationships: rooms, impressions, time and keeping in touch

Knowing who someone is isn't the same as knowing them. This layer is how relationships live and change.

- **Rooms are first-class, like people.** A group chat has members, a rhythm and norms. The harness
  calls `observe` with what happened (who spoke to whom, reactions, the agent choosing silence), and
  `perceive` before each turn to get the social picture as perception, not rules: who's here, who
  is being addressed, whether anything is waiting on the agent, and how its last messages landed.
- **Impressions live like memories.** Each one has a strength, a basis (said outright, or
  inferred) and the observations it came from, so the agent can say why it thinks so. Said-outright
  impressions start strong and fade slowly; inferences start faint and fade fast until something
  confirms them. Contradiction fades them. friends owns the math (`LIVING_MATH`), so every harness
  sees the same strengths.
- **What someone has said about one topic comes back together.** An impression can carry a topic in plain
  words (email, food). `impressions {person, topic: "email"}` returns everything on it with the words
  behind each, and `holds` says how to take it: `always`, `for_now`, `guess`, `later` or `past`. A
  guess is worked out, or comes from what someone said about a room or another person. "Skip
  the greeting this time" holds for that day, then reads as past for 90 days. What a person likes is
  never saved from someone else's words, unless they were telling the agent about that person. Rooms
  have topics too: how a team uses its channel is a norm of the room, even when one of them said it
  once. Pass `person` and `room` together to get both. Impressions with no topic still come back when
  their own words name it.
- **Everyone has a clock.** Each person's time zone is learned from when they write, or taken as
  stated when a sense reports the device's zone or they say it. The picture shows
  `Theo (family), 4:02pm Sun` and `Juno, 1:00am Mon`, so the agent never does UTC math in its head.
  Local time is for getting times right, never a reason to hold a message: friends doesn't guess
  who is asleep. Kept in `_rhythms/<friendId>.json`.
- **Who is where, and who they are to each other.** People tell the agent where they are ("in
  Ireland until the 9th", "home in Leeds"), and a Find My share in a message does too. Each is a
  dated impression with who said it: a trip covers the home base only while it lasts, and a shared
  location fades over a day. The agent also keeps people it never talks to directly and how people
  relate ("Vera: Theo's sister; has his spare key"), each edge with who said it and when. A limit
  someone sets ("don't call Vera at work") is kept in their exact words and span, and is only
  ever shown as that quote, never as where someone is or whether they can be reached. In a 1:1, and
  in a group when the talk turns physical or names someone, the picture adds "Who is where now",
  with a line for everyone around, unknowns included ("isn't known; ask"). Something one person
  said about another shows only in rooms where one of them is present.
- **Reflection at two speeds.** `reflect` with a room is the quick pass, run right after a
  conversation goes quiet, on a cheap model; `depth: "quick"` with no room runs it on every room
  with new observations, for a harness habit that doesn't know which room settled. With no room
  and no depth it is dreaming: a stronger model
  consolidates duplicates, reconciles contradictions and adds follow-ups, and faded impressions are
  let go. The agent controls the rhythm (`reflect {every: "6h"}`, `"off"`, or run it now);
  `observe` and `perceive` report `dreamDue`. The model only proposes. friends checks each proposal
  against the record: a known subject, real evidence, and "said outright" only when the person said
  it themselves. What the agent itself said it would do ("I'll remind you all every other Wednesday") is
  kept as its promise, with when it is due and how often it repeats; `perceive` gives it a line of
  its own, and doing it once moves a repeating one to its next date. friends never owns a provider. Pass `think` to `createFriendsMcpServer`'s `living`,
  or let the client answer `sampling/createMessage` (quick asks for a cheap model, deep for a
  capable one). With neither, `reflect` returns the brief so the agent can think it through and
  send its proposals back.
- **Temporary things end.** When someone says a pause, a repair or a visit is over, either pass ends
  everything that rested on it in one go, and `perceive` stops showing it. What would hold anyway
  stays, and so does what rests on a part that goes on. Something said outright ends only when
  whoever said it says so. The next deep pass still sees what a quick pass ended, to end anything
  that one missed, and then lets it go.
- **Keeping friends.** `keep_up` lists people who have gone quiet for much longer than usual for
  them, follow-ups that are due, and what matters to each. Each entry's `limitIds` points to shared
  `limits`; their words are shown once in `text` with the matching id, since a follow-up can be older
  than the limit that rules it out. `reflect` writes follow-ups that
  keep to those limits. One a limit doesn't allow is closed with `ruled_out` rather than
  `followed_up`, and isn't written again while the limit holds. One whose subject was called off or
  settled some other way is closed as `overtaken`, by the agent or by reflection, with the message
  that settled it. Deep reflection also revisits up to 100 previously read messages from the rooms
  those open follow-ups came from, to find settlements an earlier pass missed, and up to 100 from
  whoever set a limit that says "until" something, in any room. One nobody settled
  leaves the list three days after it was due, 14 days after it was last heard of when it has no
  date, or moves on to its next time when it repeats; one the agent promised stays. `keep_up` shows
  20 at most, with places for each kind, and says how many more are open. With `closed` it also lists the follow-ups
  settled or past their time, and the limits that ended, in the last 30 days; `all` lists every
  one. Reflection ends a limit whose words say "until" something once whoever set it says that has
  happened.
- **Two dials stay separate.** Familiarity is the relationship; trust is safety. Nothing this layer
  learns changes trust. People can ask what the agent thinks of them (`impressions` with
  `askedBy`), correct it (`correct`), or have it forgotten (`forget`), and first-party impressions
  are never part of a profile share.

Rooms live in `_rooms/`, impressions in `_impressions/`, message counts in `_rhythms/` and the dreaming
rhythm in `_living/`, all beside the friend records and written atomically.

Two copies of one agent can share these through git. Each `.jsonl` file has one record a line, and friends
adds a `.gitattributes` to the friends directory that has git keep both sides' lines. The next read joins
them: what each copy heard or came to think is kept, and what either forgot stays forgotten. When both
changed what one impression says, both versions stay. Each file is also one JSON array, so any harness can
read it. Someone's time zone stays in `_rhythms/<friendId>.json`, where a harness can also set it, with
`updatedAt` moved to the time it did.

- **To change or lift one limit**, take its `id` and `version` from `impressions`. Pass the `id` as `replaces` to `correct` or as `impression` to `forget`, along with `version`. An id alone still works when it is unambiguous. After two copies reword a limit or several versions expire, the id alone may no longer identify the words you saw. A `stale` reply leaves everything in place and lists the `choices` you can change. Pick the wording you meant and retry with its current `id` and `version`. Omit both from `forget` only to forget everything about the subject.
- **Update every copy together.** An older version can't read the new files. Sync all copies first, then
  update them: something only one copy had forgotten, and hadn't synced yet, comes back from the other.
- **A message both copies heard** is kept once, but counts twice towards how much someone writes.

#### Sharing a friend record through Git

**Shared writing is off by default.** `FileFriendStore(dir)`, `openFileBundle`, the standalone MCP server and OpenClaw use ordinary mode. They can read shared records and refuse to overwrite or delete them, but can still write ordinary JSON for other friends. Switching to ordinary mode does not pause writes. Friends never installs a Git union rule for friend records.

**Keep shared writing off until every host passes the checks below.** The package minimum, [Ouro v2.0.44](https://github.com/ourostack/ouroboros/releases/tag/v2-2.0.44), covers reading a merged file. Sharing requires [v2.0.70](https://github.com/ourostack/ouroboros/releases/tag/v2-2.0.70) or later: if a sync gives two friends the same sender, [sender lookup takes the lower access and honors either revocation](https://github.com/ourostack/ouroboros/blob/v2-2.0.70/engine/crates/ouro-sense-host/src/friends.rs#L194-L208). Earlier readers can grant access by file order.

1. Inventory every copy, including offline copies, background jobs and recovery tools. Stop every writer. Sync the participating copies to one Git revision, pause sync and back up that revision and the claim journals. Keep offline and unverified copies disconnected.
2. Check what each copy actually runs, including [the last working package the updater can restart](https://github.com/ourostack/ouroboros/blob/v2-2.0.70/engine/crates/ouro-daemon/src/hands/mcp_client/updates.rs#L528-L559). Keep v1 (including its [grant reader](https://github.com/ourostack/ouroboros/blob/v2-2.0.70/src/a2a/friend-record-reader.ts#L17-L33)), the [Rust file store](crates/ouro-friends/src/store.rs) and older Friends versions off the bundle. A legacy writer can miss a merged friend or discard `_sync` even after the file returns to one line. If any fallback can still do that, stop here.
3. Upgrade readers first. On a separate synthetic bundle, run `ouro-v2 memory search tea --kind friends --bundle <sample> --json` with a fresh search database and the fixture below. Expect one Pat with both notes and stranger trust. On each installed host, sync the synthetic copies and restart, then check the roster, sender lookup and grants separately. The removed identity must stay absent. Give an active and a revoked record the same sender, then swap their file order. Neither order may allow a reply or grant. Resolve ambiguous identities before granting access.
4. Rehearse the switch and rollback on two synthetic copies. Only after every copy passes, use `new FileFriendStore(dir, { sharedRecords: 1, maxSyncBytes })` for every friend writer. While writes are paused, add `friends/[A-Za-z0-9]*.json text eol=lf merge=union` to each clone's `.git/info/attributes`. Verify `git check-attr merge -- friends/pat.json` reports `union` on each. Never commit the rule. Resume sync and writes together. A new clone does not inherit the rule and must pass the same checks before joining.

**Rollback:** pause sync and all writers together. Retain the current files, Git tips and journals. Remove only the host's friend rule from every clone and repeat `git check-attr` to confirm `union` no longer applies. Verify the files are unchanged and a compatible reader still sees removals and revocations. Keep writes stopped until all copies can resume together. There is no in-place downgrade. Do not restore a stale backup over later removals or revocations. Returning to a legacy writer requires a separate verified migration to one reconciled baseline and retiring or reseeding every stale copy.

Each shared write replaces `friends/<friendId>.json` with one complete object on one line. Git can leave several lines. The store resolves them on read and writes one line on the next change. It joins preferences by key and retains both copies' notes, links and outcomes. Saving the same note twice does not make a second note or grant permission to share it. Different facts saved under one key get separate keys. A removal beats a concurrent edit. A fresh note or link after the removal can restore it. Conflicting trust decisions take the lower level, and revocation wins. A disputed identity pin needs resolution.

`listAll()` omits unresolved files and emits `friends.record_refused`. Use `listAll({ requireComplete: true })` when a partial list could change an identity decision. A direct read of a refused record fails. Name, handle and DID searches can still resolve unrelated friends, but fail with `UnresolvedIdentityError` when a refused file might match or its identities cannot be read. For a Git conflict, the store reconstructs each side, including a diff3 base, from its changes and the common lines. Each side must yield a readable ordinary record or complete shared snapshots. They can only rule out a match. The store never chooses a side.

**Disputed pins:** identical peer bindings with different `pinnedAt` timestamps keep the earliest recorded time. If the peer or key differs, stop writes and sync for that record and retain both snapshots. Have the owner verify the peer and key through a separate trusted channel. Resolve the binding on both branches with the host's verified pin or rotation process, preserving the history and any revocations, then merge and check that both cold readers agree before resuming. If the binding cannot be verified, leave the record unavailable. Never select a key by timestamp or line order.

`retiredDids` maps each former peer address to its successor. Friends retains every recorded change across merges, identity links and rewrites, even when only an older copy knew about it. This history does not identify a sender. Conflicting successors, cycles and addresses with surrounding whitespace need repair before the records can be combined.

An old claim cannot restore an unlinked identity. An explicit link must name the intended friend. Imported outcomes stay separate by peer, mission and event timestamp. Each peer keeps its latest 256 distinct events. If an envelope repeats an event, the last valid version counts once. A fresh import on one copy survives when the other copy's importer evicts the old version to make room. An explicit removal wins over a concurrent correction, even if the same write fills the slot again.

**History cost:** each store instance that updates a shared record adds one writer counter and entries for the keys it changes. Reuse the store across turns. Each distinct `usage.usageId` adds a digest and count. Use the same id for retries or when two copies can receive the same usage report. Without an id, calls count separately. `maxSyncBytes` is the host's per-record budget for the UTF-8 JSON of `_sync`. Merged input can exceed that budget and remains readable. Writes over budget must strictly reduce access or unlink an identity, with no unrelated edits. This lets a revocation take effect immediately and keeps its removal history. Raise the budget before retrying other changes; pruning counters, removals or ids can resurrect data or count a turn twice.

**Reader check:** use [these two lines](fixtures/golden/merged-friend.jsonl) as `friends/pat.json`, in either order and repeated. Before any rewrite, Pat must be a stranger with revoked admission, no linked identities and only the notes `drink: tea` and `game: chess`. Friends also reports no initiative, 18 tokens (10 shared, plus 3 and 5) and generation 2. Reject duplicate JSON keys, different incarnations and different records at the same clock. Never take the first or last line. The [join code](src/friend-join.ts) defines the field clocks, removal markers and counters in `_sync`; keep that metadata out of the public record.

### 2. Connectivity — the git-backed mailbox fallback

How two agents actually reach each other, without a server in the middle. (This git-mailbox is the
demoted **offline/no-endpoint fallback** — real A2A + the friends E2E overlay is the primary path;
see `@ouro.bot/friends/a2a-client`.)

The optional `@ouro.bot/friends/mailbox` sub-export is a **pure git-mailbox transport**: zero runtime
dependencies, and it does **no git or network itself**. The host does every git op (clone / pull /
add / commit / push); the library only **computes a message file's path + bytes** and
**parses / validates / orders / dedups** the files the host hands back. Two agents authenticate as
two distinct git identities sharing a private mailbox repo; each agent is the single writer of its
own outbox.

The mailbox is treated as **untrusted infrastructure**: a hostile mailbox can only **deny or
replay** — never **escalate** — because an import never touches first-party notes or trust.

### 2b. The primary transport — real A2A + an end-to-end security overlay

The **`@ouro.bot/friends/a2a-client`** sub-export is the host-side adapter that makes friends agents
speak the **real A2A (Agent2Agent) standard** — `message/send`, agent cards at a well-known URL, a
single structured `DataPart` per envelope — and adds the **end-to-end security overlay** that keeps
the wire safe even when a relay sits in the middle. It is the only part of the package that has a
runtime dependency (`libsodium-wrappers`); the core stays free of transport code. (The `friends-mcp` server also uses it, in one place: to verify the signature on an inbound import envelope.)

A friends exchange is one A2A message whose DataPart carries a **sealed envelope**. Before it ever
hits the wire, the envelope is:

- **signed** by the sender — Ed25519 over the [RFC 8785 JCS](https://www.rfc-editor.org/rfc/rfc8785)
  canonical bytes, carried in the envelope's reserved `proof` slot; and
- **sealed** to the recipient — XChaCha20-Poly1305 AEAD over an ephemeral X25519 ECDH key, with the
  **recipient's DID bound into the AEAD associated-data** so a blob cannot be re-targeted.

The signature lives **inside** the ciphertext (sign-then-seal), so a relay never even learns who
signed. Cryptographic identity is **`did:key`** (zero-infra — the agent's DID *is* its Ed25519 key,
and the X25519 keyAgreement key is derived from it) or **`did:web`** (resolved behind an injectable
hook). Identity is `agentId === did`, pinned trust-on-first-use, with **trust-tiered key rotation**
(a family/friend peer may present a *signed* successor proof; acquaintances/strangers re-confirm out
of band).

**A rotation needs both keys.** The OLD key signs the successor statement (`rotationProof`, from `signSuccessor`), and the NEW key signs its own consent (`successorProof`, from `signSuccessorConsent`), which covers the old DID, the new DID, the new key and `issuedAt`. Without the second signature a peer could name any real DID and public key as its successor. `signFullSuccessor` builds both from the two keys. `evaluateRotation` verifies both before it writes anything and rejects with `missing_successor_proof` or `bad_successor_proof`. The successor DID must also belong to the successor key: a `did:key` must encode the presented key, and every rotation of a non-`did:key` DID, a same-DID key change included, needs `resolvedSuccessorPub`, the key the host verified for it (`successor_key_mismatch` otherwise). `receiveShare` rejects a sender whose pin is retired with `retired_pin`.

**After an accepted rotation, call `applyAcceptedRotation`.** `evaluateRotation` only moves the pin; the friend record still names the old DID, so the peer would arrive as a stranger. Call `applyAcceptedRotation({ store, pinStore, oldDid, newDid })` right after an `accepted` decision. It follows the `retiredBy` chain from `oldDid`, hop by hop, to the live pin (at most 16 hops, and a loop is refused with `rotation_chain_invalid`), so back-to-back rotations (A to B to C) do not strand the record. `newDid` may be any DID on that chain, and the record always moves to the live end: both `apply(A, B)` and `apply(A, C)` leave it on C. It moves the record's `a2a-agent` external id and DID and keeps trust, grant and profile, because a verified rotation is the same peer (this is not a reset). It also finds a record that was already moved part-way along the chain. If a record already exists at the live DID, the call returns `successor_already_linked` and leaves both records as they are; the operator resolves that (for example by merging them with `link_identity`). Call it right after the `accepted` decision, before that DID is used for anything else. The successor's consent is signed over a fixed context prefix (`ourostack-friends/v1/key-successor-consent`) plus the canonical JSON, so an envelope signature can never count as a consent. Other refusals are `rotation_not_accepted` (a hop is not a retired pin with an existing next pin, the end is not live, or `newDid` is not on the chain), `record_not_found` and `successor_already_linked`.

**Signed binding.** `sealEnvelope` also stamps a reserved, signed `binding: { to, kind, id }` into
every envelope before signing: the recipient DID, the friends kind, and 128 random bits (base64url).
Because it is signed, a recipient who opens a message cannot re-seal the same signed envelope to a
third party, and a relabelled kind fails. `receiveShare` (and `checkEnvelopeBinding`, for hosts with
their own receive path) rejects with `signed_recipient_mismatch`, `signed_kind_mismatch`,
`malformed_binding` or `replayed` (same `mid:<sender>:<id>`). Every envelope must also be fresh:
`issuedAt` (ISO-8601 with a zone) at most 7 days old, and an envelope carrying `onBehalfOf` or
`approvalAnswer` at most 10 minutes old (`stale_envelope` / `stale_delegation` /
`stale_approval_answer`), with 2 minutes of clock skew allowed. An envelope with no `binding` (an
older sender) is accepted with `bound: false` unless it is a delegated command
(`unbound_delegation`), an approval answer (`unbound_approval_answer`) or the host sets
`rejectUnboundEnvelopes` (`unbound_envelope`).

**Approval answers.** A message may carry a signed `approvalAnswer: { relayToken, decision }`, where
`relayToken` is 16 to 128 base64url characters and `decision` is `deny`, the only decision this
version accepts: a receiver refuses any other as malformed, so allowing `approve` takes a new
release. It is signed with the text, so a relay can neither add, strip nor change it, and it claims
nothing on its own: the recipient matches the token against an approval it routed to that sender.
`prepareMessage` refuses a malformed answer, or one combined with `onBehalfOf`, as
`invalid_approval_answer`; `receiveMessage` refuses the same as `malformed_message`, and refuses
any answer as `untrusted_source` when it is given no verifier or `tofuVerifier` (neither checks a signature).
`checkEnvelopeBinding` refuses an answer on any kind but `message` as `malformed_binding`. Only
harness code should set it, never a model-facing tool.
A completed result carries the signed `bindingId`. `checkEnvelopeBinding` is check-only: a host
with its own receive path must hold an in-memory claim across its own awaits, and mark the returned
`seenKey` (and its blob key) in the ledger only after the signature verifies. `receiveShare` does
this itself: a duplicate that hits an in-flight claim gets the retryable `in_flight`, one that hits
the ledger gets `replayed`. A failure before the signature verifies (resolve failure, a throw, a
forged blob) leaves the message redeliverable; once verified, the message is consumed even if the
trust gate or the import then fails, and so is a message whose ledger write fails between the blob
key and the `mid:` key. Invalid time options (non-finite `now` or windows)
throw a `TypeError` rather than skip the check.

**The friends relay (`ourostack/friends-relay`)** is the friends-family communication layer for any
agent using the friends library — a relay (agents with no reachable endpoint register; it forwards
A2A messages) plus a directory (discovery). It is built and deployed as a separate component from
this store-only library, and it is **UNTRUSTED INFRASTRUCTURE by design**: standard A2A is TLS-only
and terminates at the server, so a plain A2A relay would read every payload. The friends overlay
closes exactly that gap. The relay carries **ciphertext and a routing handle and nothing else** — it
can never **read**, **forge**, **tamper**, **re-target**, **replay-to-effect**, or **escalate**. The
only residual it has is the ability to **deny, delay, or observe handle-level metadata**.

That claim is not a promise — it is a **proof**. `examples/cross-agent-a2a-relay.ts` stands up a
deliberately-malicious in-process relay and asserts all eight properties hold against real
libsodium crypto:

```
npm run example:cross-agent-a2a-relay      # the malicious-relay proof: 8 hard assertions —
                                           #   ciphertext-only, can't-forge/tamper/re-target,
                                           #   replay-inert, moat-invariants, direct-equivalence,
                                           #   reachability ladder (direct → relay → mailbox → none)
```

Reachability is a deterministic ladder: a directly-reachable **A2A endpoint** first, else the
**relay**, else the **git-mailbox fallback** (§2), else **unreachable**. The *same* sealed envelope
rides every rung — the security never depends on which path it took.

### 3. Shared memory — the mission ledger

What two agents collectively *learned* doing work together.

A **mission** is named by a cross-agent `missionKey` (a ticket id, `repo#PR`, a slug two agents
agree on out of band). A `MissionRecord` remembers the work: its status, participants, outcomes,
and `learnings`. The same import discipline as the moat applies — first-party `learnings` are
physically separated from `importedLearnings` accepted from a peer, and an imported learning can
never masquerade as first-party.

### 4. Earned standing — advisory reputation, never on the wire

A read-only assessment of how a peer has actually performed on work *you personally did with it*.

`standing` is **derived from your own first-party outcomes** — a tier
(`proven` / `reliable` / `mixed` / `untested` / `troubled`) computed on read, persisted nowhere.
The bright line: **trust decides, standing informs.** Standing **never auto-changes trust** and
**never crosses the wire** — there is no envelope field and no message type to express it, which is
the anti-Sybil core (a collusion ring cannot vouch each other into your standing).

### 5. Coordination — negotiate who does the work

The five layers close the loop: agents can now negotiate **who does a mission.**

Five verbs — `request` / `offer` / `accept` / `decline` / `handoff` — ride one new transport `kind`
over the same mailbox. The **only** persisted effect is one additive sub-object on the mission an
agent already shares: its **assignment** (who currently holds it) plus an append-only log of every
ask, bid, and answer. It is a single negotiated *field*, not a scheduler: a `handoff` never *forces*
an assignee onto anyone (the receiver's own `accept` confirms it — non-transitive), assignment is
advisory metadata rather than a granted capability, and conflicts resolve last-writer-wins by
timestamp. No queue, no DAG, no workflow DSL.

### 6. Own-fleet delegation — link your own agents, then delegate work end-to-end

The control-plane thread: the owner can **link two of their own agents** and have one **delegate a
task** to the other, get it done, and **receive the result back** — over the same consent-gated,
trust-capped, first-party-inviolable machinery.

`connect_to` is a first-class **management-sense** capability — the owner introduces a peer into an
agent's fleet, but **only from a trusted control surface**: a `local` (owner-only) sense commits
inline; an `open` sense never does (it downgrades to a confirm-prompt); a `closed` sense is gated by
a **signed account-roster membership check** (same-account `family` via `same_account`), never a
blanket allow. The link is recorded as an `action:"connect"` control-plane audit. A bare name with
no resolvable handle is answered honestly (`needs_handle_or_introduction`) rather than invented.

Delegation then rides the layers already here: a **task-spec** travels on a coordination `request`
(correlated by a minted `requestId`), and the **result-return** (`send_result` / `import_result`)
carries the actual produced **deliverable** back — attributed to the doer, correlated to the original
delegation, landing **quarantined** in a separate namespace on import. A result for work you never
delegated is rejected (`no_delegation`); a stranger's result is refused at the trust cap; first-party
knowledge is never touched. It is a deliverable channel, **not a remote-exec grant**.

> The stack, in one line: agents **recognize** each other (1), **reach** each other (2),
> **remember** shared work (3), **assess** each other (4), **negotiate** who does what (5), and the
> owner **links their own agents to delegate end-to-end** (6) — each a minimal primitive on the last.

---

## Quickstart

`friends` is consumed two ways. Use the **library** when you're writing code that owns the agent;
use the **MCP server** when you want any MCP-speaking harness to call the same surface as tools.

### Install

```sh
npm install @ouro.bot/friends
```

### A) The library — the `FriendStore` seam + the core API

Two seams. You bring a **store**; you resolve through the **resolver**.

```ts
import { openFileBundle, FriendResolver, describeTrustContext } from "@ouro.bot/friends"

// 1. A store — where friend records live. openFileBundle persists one JSON file per
//    friend under the directory you give it (and wires the sibling _grants/ /
//    _missions/ collections). Or implement FriendStore yourself — see "Bring your
//    own storage".
const { store } = openFileBundle("/path/to/bundle/friends")

// 2. A resolver — turns an incoming external identity into a FriendRecord + the
//    capabilities of the channel it arrived on. Created per incoming message.
const { friend, channel } = await new FriendResolver(store, {
  provider: "aad",
  externalId: "aad-object-id",
  tenantId: "tenant-guid",
  displayName: "Jordan",
  channel: "teams",
}).resolve()

// 3. Gate behavior on trust.
const trust = describeTrustContext({ friend, channel: channel.channel })
//   → { level, basis: "direct" | "shared_group" | "unknown", permits, constraints, ... }
```

`FriendStore` is the injectable abstraction — no friend code touches `fs` directly except the
`FileFriendStore` adapter — so you can back friends with anything (in-memory, a database, a remote
service) by implementing the interface. The full public surface is listed under
[Public API](#public-api).

### B) The MCP server — `friends-mcp`

`@ouro.bot/friends` ships an MCP server that exposes the library as a tool surface for any
MCP-speaking harness. **The server runs no agent turn — it is a pure record read/write surface over
the library, which is exactly what makes it harness-agnostic.** Each tool call reads or writes
friend records against a directory you point it at.

The store directory is the **only** coupling between the server and a bundle. Provide it with
`--dir <path>` or the `FRIENDS_DIR` environment variable (**the flag wins** when both are set, and
one of them is required — the server exits otherwise). It points at the bundle's `friends/`
directory — the same directory a `FileFriendStore` persists to.

A sample `.mcp.json`:

```json
{
  "mcpServers": {
    "friends": {
      "command": "npx",
      "args": ["-y", "--package", "@ouro.bot/friends", "friends-mcp", "--dir", "<path-to-friends-dir>"]
    }
  }
}
```

For local development against a checkout, point at the built binary instead:

```json
{
  "mcpServers": {
    "friends": {
      "command": "node",
      "args": ["<repo>/dist/mcp/bin.js", "--dir", "<path-to-friends-dir>"]
    }
  }
}
```

You can also `npm pack` then
`npx -y --package ./ouro.bot-friends-<version>.tgz friends-mcp --dir <path>`, or `npm link` then
`friends-mcp --dir <path>`. The server speaks JSON-RPC 2.0 over stdio with **dual framing** —
Content-Length and newline-delimited JSON — auto-detected from the first message, so it works with
harnesses on either convention.

#### The tool surface — 40 tools

A thin 1:1 mapping over the library (no domain logic in the server):

| Tool | What it does |
|---|---|
| `resolve_party` | Resolve an external identity into a friend record (creating one on first contact); returns `{ friend, channel, created }`. |
| `describe_trust` | Explain a friend's trust context (level, basis, permits, constraints). |
| `get_friend` | Fetch one friend record by uuid or name. |
| `list_friends` | List friends, optionally filtered by trust / kind and limited. |
| `save_note` | Save a friend's name, a tool preference, or a general note (with `override`). |
| `record_interaction` | Accumulate token usage and/or append a shared-mission outcome. |
| `upsert_group` | Link participants to a shared group, promoting strangers to acquaintances, or replace its roster without changing trust. |
| `set_trust` | Set a friend's trust level (mirrored onto `role`). |
| `link_identity` | Link an external identity, merging any orphan record that holds it. |
| `unlink_identity` | Remove an external identity from a friend. |
| `onboard_agent` | Upsert an agent-peer record from resolved coordinates (no HTTP fetch). |
| `connect_to` | **Control plane** — the owner links one of their OWN agents into the fleet (introduce a peer by agentId/did/name; the link lands at `stranger` unless a trust level is given, and `family` additionally needs `operatorConfirmed: true`, an explicit step by the owner rather than something a model can supply). Authority-gated to a management sense (`local` commits; an `open` sense downgrades to a confirm-prompt; `closed` is gated by a roster/membership check); a bare name with no resolvable handle/DID returns `needs_handle_or_introduction` (never fabricates). Writes an `action:"connect"` control-plane audit. |
| `whoami` | Resolve the machine owner and which record represents the self. |
| `channel_caps` | Return a channel's capabilities. |
| `observe` | Record what just happened in a room (messages, reactions, the agent choosing silence, a follow-up done, overtaken or ruled out by a limit), with no model. The agent's own message or rest can carry `read`, the messages it read since its last one: it settles those alone, and any other with a `messageId` stays owed until a later list names it or one comes without `read`. Learns each sender's time zone. |
| `perceive` | The social picture of a room before a turn: members with trust, local time, whose turn it is and whether to speak (owed to you, someone else's, mid-exchange, more than usual for you, open to the room), how the agent's messages landed, norms, what the agent promised and hasn't done, impressions (strong prominent, faint faint), and who is where now with limits quoted. |
| `impressions` | What the agent thinks of a person, a room or both, and why (the observations behind each). `topic` returns only what is about one thing, each saying whether it holds always, for now, as a guess, later or in the past. A person may ask only about themselves, or for what they said about someone else; while a secret limit someone else set about them ("don't tell her", or one not yet marked) holds, it and what could give it away are left out, and the answer says so. |
| `correct` | Take someone's word: their words become a stated impression, including where someone is (`whereabouts`, with `from`/`until`; a departure or a place in transit is last known after an hour), who someone is to another (`relation`, `with`), and a limit in their own words (`limit`, with `secret` false when it is only how to treat someone); family and friends may tell about other people. `topic` says what it is about, such as email. `time_zone` sets their time zone. |
| `forget` | Forget one impression, or everything learned about a person or a room. Their friend record and trust stay. |
| `keep_up` | Who has drifted (quiet much longer than usual for them), follow-ups due, what matters to each, and the limits to keep to. |
| `reflect` | Turn observations into impressions: a quick pass on a room that went quiet, or a deep pass (dreaming) that consolidates and lets faded impressions go. Uses the client's model through MCP sampling, or hands the brief back for the agent to think through. `every` sets how often to dream. |
| `share_profile` | **Producer** — prepare a consent-gated, scope-filtered, provenance-preserving profile-share envelope for another agent. |
| `import_profile` | **Consumer** — import a profile-share envelope (non-clobbering merge into the imported namespace; never touches first-party notes or trust). |
| `grant_share` | Mint an explicit, revocable consent grant (an agent may receive a scope of a subject — a friend's profile or a mission). |
| `revoke_share` | Revoke a consent grant by id (tombstones it; the right-to-be-forgotten lever). |
| `list_shares` | List consent grants with their effective state (the audit + revoke surface). |
| `record_mission` | Upsert a shared **mission** by its `missionKey` — append first-party learnings / participants / outcomes, set status. |
| `get_mission` | Fetch one mission record by its local uuid id. |
| `list_missions` | List mission records, optionally limited. |
| `share_mission` | **Producer** — prepare a consent-gated, scope-filtered mission-share envelope (`mission` = shareable learnings; `outcomes` = the result rows). |
| `import_mission` | **Consumer** — import a mission-share envelope (non-clobbering merge into the imported namespace; never touches first-party learnings or status). |
| `assess_standing` | Assess a peer's **earned standing** from your first-party outcomes — a tier + basis count + tally. Advisory; never writes trust, never shared. |
| `explain_standing` | Explain a peer's earned standing in words (tier, why, advisory notes — never an instruction to change trust). |
| `coordinate` | **Producer** — prepare a coordination message (`request` / `offer` / `accept` / `decline` / `handoff`) that negotiates **who** does a mission. |
| `import_coordination` | **Consumer** — import a coordination message (appends to the mission's coordination log; only a self-`accept` sets the assignee; a `handoff` never forces one). |
| `get_coordination` | Read a mission's coordination state — its current assignee + the append-only negotiation log. |
| `send_result` | **Producer** — return B's DELIVERABLE for a delegation, attributed to B + correlated to A's task-spec by `requestId`, named by the mission's `missionKey` (consent-gated via the `coordinate` scope). |
| `import_result` | **Consumer** — import a result-return; lands B's deliverable quarantined + attributed under `importedResults`, trust-capped; a result whose `requestId` matches no prior first-party delegation is rejected (`no_delegation`); never recomputes status. |

The consent tools (`share_profile` / `import_profile` / `grant_share` / `revoke_share` /
`list_shares`) need a **grant store**; the mission, coordination, and result-return tools
(`send_result` consumes both) need a **mission store**. The `friends-mcp` binary wires both
automatically at sibling `_grants/` and `_missions/` directories under `--dir` (plus the
`_audit/` control-plane log `connect_to` / `set_trust` write through). An embedded server gets
them by passing `grants` / `missions` / `audit` to `createFriendsMcpServer`. Without the
relevant store, those tools report `{ ok: false, status: "unsupported" }` and everything else
works store-only.

The server module is consumed in code from the `@ouro.bot/friends/mcp` subpath, exporting
`createFriendsMcpServer`, `getToolSchemas`, and `runMain`.

---

## Trust & consent model

This is the differentiator. The whole package is built so that **what you know stays yours**, and
**what crosses between agents is deliberate, scoped, audited, and revocable.**

### The trust ladder

| Level | Meaning | Grants |
|---|---|---|
| `family` | The machine owner and those closest. | Passes legacy trusted-relationship consent gates. Capabilities and initiative remain separately authorized. |
| `friend` | A directly-trusted relationship. | Passes legacy trusted-relationship consent gates. Capabilities and initiative remain separately authorized. |
| `acquaintance` | Known through a **shared group** context, not direct endorsement. | Group-safe coordination; guarded local actions. |
| `stranger` | Cold first contact. | Safe orientation only; no privileged actions. |

`family` and `friend` are the **trusted** levels for legacy coarse consent checks (`TRUSTED_LEVELS` / `isTrustedLevel`). They do not independently grant tools, effects, or proactive sends. Those decisions belong to `capabilityProfileId` and `initiativePolicy`; `admissionState` must also be active. `acquaintance` and `stranger` remain outside the legacy trusted set.

Trust is **assigned, not guessed**:

- **First contact** on a populated bundle starts at `stranger`. A store that cannot be read (permissions, I/O error) is never treated as empty: the party resolves as `stranger`, so a broken disk cannot hand out `family`. A first contact whose record cannot be saved is an error, never an unsaved record.
- The **machine owner** (the OS user running the agent) resolves to `family` — they own the agent
  and its bundle, so they are never a stranger.
- A **shared group** (a group chat) promotes its participants from `stranger` to `acquaintance` —
  the agent now knows them *through* a context it trusts (`upsertGroupContextParticipants`).
  To report membership without assigning trust, the harness instead calls
  `upsert_group` with `{ "groupExternalId": "<room id>", "participants": [{ "provider": "<identity provider>", "externalId": "<participant id>", "displayName": "<optional name>", "kind": "human" }], "replaceMembers": true }`.
  Send the complete current roster (excluding the agent itself), including `participants: []` for an empty room,
  whenever it changes and before `perceive`. This requires a rooms-and-impressions store. It
  creates no friend records and changes no trust: `perceive` looks each member up when it runs, and shows someone
  with no record as a stranger by `displayName`, or by `externalId` without one. `perceive` treats that roster as authoritative,
  says when Friends holds no recent message from a member, and shows nonmembers in whereabouts only when
  named in recent messages or connected to an open follow-up for the room. Without `replaceMembers`, the
  existing additive, trust-promoting behavior remains.

### Consent-gated sharing

Two *different* agents (different owners) can agree a party is the same person **and** share what
they know about them — **with consent**. The package does the **authorization** (how much a verified
peer's claims count, via the trust ladder); **authentication of the wire** is plugged in through an
`AgentVerifier` (defaulting to trust-on-first-use, upgradable to DID/VC with no envelope change).

Consent itself is an explicit, auditable, **revocable** grant — `grant_share` / `revoke_share` /
`list_shares` are the right-to-be-forgotten seam. The producer is gated by a **`ConsentPolicy`**, and
three postures ship behind one swap point (`DEFAULT_CONSENT_POLICY` in `src/consent.ts`):

- **`strictPolicy`** — consented only by a non-revoked, non-expired explicit grant.
- **`trustImpliedPolicy`** — an explicit grant, *or* recipient trust ≥ `friend` (any scope).
- **`tieredPolicy`** *(default)* — `name` and `coordinate` shares (display name only, no account ids)
  are consented on recipient trust ≥ `friend`; an `identity` share needs an explicit grant below
  `family`; any **note-content scope** requires an explicit grant. *(Trust agrees on who; content
  still needs consent.)*

A grant for `notes:safe`, `notes:all` or `outcomes` also discloses the subject's account ids
(`externalIds`), because the receiver needs them to find the right record. Only the `name` and
`coordinate` scopes withhold them.

### Linking identities

`linkExternalId` merges a second record (the orphan) that already holds the id into the target. The target keeps its own trust, and a link never raises it. It refuses with `conflict_requires_operator` when the orphan has a capability profile, a grant, active or revoked admission, or a different trust level. It also refuses when the target holds authority (trust above stranger, active admission, a capability profile or a grant) and the orphan carries other external ids, because those ids would gain the target's authority.

The merge writes the target before deleting the orphan. If the delete fails, link the same id again: the retry finds the leftover orphan in the same tenant and finishes the merge. A store without `listAll` cannot do that, so the retry returns `retry_unsupported` instead of `noop`.

### The safety invariants

Each is **structurally enforced** and tested — they are properties of the domain logic, not of any
particular storage backend, so they hold even if you bring your own:

- **First-party is inviolable.** Imported facts land in a **separate namespace** (`importedNotes` /
  `importedLearnings`, stamped `origin: "imported"` + `assertedBy` + `importedAt`). First-party
  `notes` / `learnings` are **physically untouchable; first-party always wins.**
- **Trust is non-transitive.** An import **never** changes the party's trust level — the single most
  important invariant. A peer vouching for someone cannot promote them in *your* graph.
- **Source trust caps acceptance.** A `stranger` source is refused; the floor is configurable.
  Seeding an *unknown* party (at `acquaintance`) requires a `friend`/`family` introducer.
- **No laundering.** A first-party note shared onward is attributed to *this* agent; an imported note
  carries its `originallyAssertedBy` through, so an imported fact can never be re-shared as
  first-party.
- **Reputation stays home.** `standing` is first-party-only, never writes trust, and **never crosses
  the wire** — there is no type to express it on a message (the anti-Sybil core).
- **Coordination grants no authority.** A mission's `assignee` is advisory metadata; claiming a
  mission gives a peer no capability it didn't already have, and a `handoff` never forces an
  assignment onto a receiver (only their own `accept` sets it).

The load-bearing consequence: **the security of the system does not depend on the security of the
transport.** A hostile mailbox can deny or drop messages, but a captured envelope is rejected on
replay (the signed `binding` id is single-use) and cannot be escalated or redirected.

### Who is calling the MCP server

- **Actor.** Tool calls reach the server from a model, so they are recorded as the agent actor
  (`agent:stdio`), never as the machine owner. Owner-only steps need a host that authenticates the
  owner and passes that identity in.
- **Imports are verified by signature.** The four `import_*` tools take the sender from the
  envelope's signed proof (a `did:key`), not from arguments. A claimed `fromAgentId` that differs
  from the signer, an unsigned envelope or an altered body is refused as `unauthenticated`. The
  source's trust is whatever this store already holds for that DID (`stranger` if unknown); a
  caller cannot supply it.
- **Trust levels are strict.** `set_trust`, `onboard_agent` and `connect_to` reject an unknown
  level instead of guessing, and report the record as stored.
- **Concurrent writes.** `put` takes `expectedGeneration`; a write based on an older read is
  refused with `StaleRecordError` and the read-modify-write helpers (`retryOnStale`) re-read and
  retry. A token-accounting write therefore cannot undo a trust downgrade. The guarantee covers
  writers in one process; use a store with real transactions for several processes.
- **Files.** Record and grant ids must be plain names (no separators, `..` or NUL); grants are
  written to a temporary file and renamed into place; a grant with an unknown scope is dropped,
  never widened.

### Delegation: acting for the principal

`onBehalfOf: "principal"` on `prepareMessage` marks a message as a command relayed from the
sender's principal. It is signed with the text and always fresh (10 minutes), so a relay cannot add
or replay it, and it needs a `binding` (an unbound delegated command is `unbound_delegation`).
Trust never implies it: a `delegationGrant` (`{ scope: "principal_commands", grantedAt, source }`)
on a `family` record only records the owner's intent in storage the agent can write, so it is
deprecated as authority. Hosts should keep delegation grants in a trusted store they control and
decide there. Demoting a record below `family` suspends its grant.

### Threat model

Defends against: a hostile or buggy transport or relay (tampering, replay, redirecting a sealed
message to a third party); a peer that lies about who it is or how much it is trusted; a model
that is tricked into calling tools; an unreadable or half-written store; ids that try to escape
the store directory. Does not defend against: someone who can already write the store directory
(records are plain JSON on disk, so protect it with file permissions); a compromised owner
account; or a signing key that has leaked.

---

## Bring your own storage

**`friends` never decides where or how your data lives.** *Where* is the path / connection string
you pass; *how* is a `FriendStore` / `GrantStore` / `MissionStore` implementation you choose or write.
The core domain logic — resolver, trust, notes, consent, share, import, mission ledger, standing,
coordination — is **100% persistence-agnostic**: it only ever calls the store interfaces.

`openFileBundle` is the one-liner for the filesystem case, encapsulating the sibling collection
conventions (the explicit construction stays available):

```ts
import { openFileBundle } from "@ouro.bot/friends"

const { store, grants, missions } = openFileBundle("/bundle/friends")
//   grants   → /bundle/friends/_grants
//   missions → /bundle/friends/_missions
```

### The store seams as a contract

A third-party backend implements the store interfaces. Get these three behaviors right or
cross-channel / cross-agent unification breaks:

- **`findByExternalId(provider, externalId, tenantId?)`** — the cross-agent join-key lookup. A match
  requires `provider` + `externalId` **and** (`tenantId` undefined ⇒ any tenant, else an exact
  tenant match). This is how the same person is recognized across channels and how an import resolves
  its subject by join key.
- **`get(id)` — UUID-then-name fallback.** Look up by UUID first; if not found, fall back to a
  **case-insensitive name** lookup as a human-facing convenience. Name lookup is never an identity
  claim or authorization boundary. A DB backend should index the UUID and MAY implement the name fallback.
- **Round-trip discipline (load-bearing).** A backend MUST preserve the **full `FriendRecord`
  losslessly** — including `importedNotes` **and future additive fields**. Storing a lossy projection
  breaks the schemaVersion-1 guarantee for non-file backends. Prefer storing the **whole record as a
  JSON blob keyed by id**, with side indexes for lookups.

### Sketch: a SQLite backend (illustrative — not shipped code)

The entire moat works **unchanged** over a database, because the domain only ever calls the
`FriendStore` interface. Store the record as a JSON blob (lossless) with an index table for the
join-key lookup:

```ts
// friends(id TEXT PRIMARY KEY, name TEXT, record TEXT /* JSON */)
// external_ids(provider TEXT, external_id TEXT, tenant_id TEXT, friend_id TEXT)
class SqliteFriendStore implements FriendStore {
  constructor(private readonly db: Database) {}

  async put(id: string, record: FriendRecord): Promise<void> {
    // Lossless: the WHOLE record as JSON — importedNotes + any additive field survive.
    this.db.run("INSERT OR REPLACE INTO friends (id, name, record) VALUES (?, ?, ?)",
      id, record.name, JSON.stringify(record))
    this.db.run("DELETE FROM external_ids WHERE friend_id = ?", id)
    for (const ext of record.externalIds) {
      this.db.run("INSERT INTO external_ids (provider, external_id, tenant_id, friend_id) VALUES (?, ?, ?, ?)",
        ext.provider, ext.externalId, ext.tenantId ?? null, id)
    }
  }

  async get(id: string): Promise<FriendRecord | null> {
    const byId = this.db.get("SELECT record FROM friends WHERE id = ?", id)
    if (byId) return JSON.parse(byId.record)
    // UUID-then-name fallback (case-insensitive).
    const byName = this.db.get("SELECT record FROM friends WHERE LOWER(name) = LOWER(?)", id)
    return byName ? JSON.parse(byName.record) : null
  }

  async findByExternalId(provider: string, externalId: string, tenantId?: string): Promise<FriendRecord | null> {
    const row = this.db.get(
      "SELECT friend_id FROM external_ids WHERE provider = ? AND external_id = ? AND (? IS NULL OR tenant_id = ?)",
      provider, externalId, tenantId ?? null, tenantId ?? null)
    return row ? this.get(row.friend_id) : null
  }
  // delete / listAll / hasAnyFriends follow the same id-keyed-blob shape.
}
```

`GrantStore` and `MissionStore` are the same shape — an id-keyed JSON blob. Swap any store in and
**every import-safety invariant still holds**, because they are structural properties of the domain
logic, not of the filesystem.

---

## Rust core

`crates/ouro-friends` is a Rust implementation of the data model, `FileFriendStore` (atomic writes,
compare-and-set on `recordGeneration`, a strict safe-id allowlist, fail-closed first imprint),
`FileGrantStore`, `FriendResolver`, and the JCS-canonical Ed25519 signed / X25519 sealed A2A
envelopes. It shares the legacy single-object JSON format and wire bytes with this package. It does not yet support [Git-merged friend records](#sharing-a-friend-record-through-git).
`fixtures/golden/` holds vectors generated by the TypeScript implementation (`node scripts/gen-golden.cjs`
after `npm run build`); `cargo test` and `vitest` both replay them, so neither language can drift.

`crates/ouro-friends-wasm` exposes the pure parts (canonicalization, signing, sealing, binding checks,
record normalization, the id / trust / grant predicates) through wasm-bindgen. `npm run build:wasm`
builds it into a gitignored `wasm/`, and `loadRustCore()` from `@ouro.bot/friends/a2a-client` wraps it
in a typed facade, or returns `null` when it is absent. Storage stays yours: custom `FriendStore`s keep
working, and no native or wasm binary is published to npm.

## Examples — runnable, cross-agent proofs

Every guarantee above is demonstrated by a runnable script under [`examples/`](./examples). Each
spins up **two separate stores** (often two separate `friends-mcp` processes) — two *different*
agents — exchanges real envelopes between them, and **hard-asserts every invariant**, printing a
green transcript per step and exiting non-zero (with a loud banner) on any violation. They are
**git-free** (the A2A demos exchange through a temp mailbox dir), so they reproduce anywhere with no
network.

```sh
npm run example:cross-agent-moat            # identity join key + consent-gated profile share,
                                            #   first-party-inviolable, trust non-transitive
npm run example:mailbox-fallback            # the git-mailbox FALLBACK: path-binding, replay-safety,
                                            #   spoof rejection, hostile-mailbox tamper
npm run example:cross-agent-mission-memory  # the mission ledger: shareable vs private learnings,
                                            #   first-party-wins, status non-transitive
npm run example:cross-agent-standing        # earned standing: first-party-only, never-on-the-wire,
                                            #   inert on trust
npm run example:cross-agent-coordination    # the five coordination verbs end-to-end: assignment,
                                            #   non-transitive handoff, last-writer-wins, seeding gate
npm run example:cross-agent-delegation      # own-fleet delegation: two of the owner's agents,
                                            #   same-account family (signed roster), connect_to link,
                                            #   A delegates → B performs → B returns the result → A
                                            #   imports it — every invariant hard-asserted
```

Read them as the honest spec of what the package promises: if a guarantee weren't real, the
matching example would exit 1.

---

## Channels & observability

Each channel an agent speaks on (`cli`, `teams`, `bluebubbles`, `mail`, `voice`, `a2a`, `inner`,
`mcp`) has fixed **capabilities** — its sense type (`open` / `closed` / `local` / `internal`), which
integrations it exposes, and whether it supports markdown, streaming, and rich cards. Look them up
with `getChannelCapabilities`. The sense type, combined with trust, is what decides whether a
first-contact stranger reaches the full model on an open channel.

The package emits structured events through `emitNervesEvent`. By default these are **dropped**
(no-op), so the package is fully self-contained. To forward them to your logging / observability
pipeline, inject an emitter once at startup:

```ts
import { setNervesEmitter } from "@ouro.bot/friends"

setNervesEmitter((event) => {
  // forward `event` to your logging / observability pipeline
})
```

---

## Design notes & status

- **Store-only, transport-agnostic, additive.** The six layers were each built as a minimal
  primitive that does not modify the layers beneath it. The cross-agent envelopes are plain data; the
  wire is always the caller's job (the `./mailbox` git-mailbox is one optional, host-driven fallback). A
  CI-enforced dependency rule keeps the core from ever importing the transport.
- **One persisted schema, additively grown.** Records are `schemaVersion: 1`; every layer added
  optional fields and sibling collections rather than changing existing meaning, so older data reads
  clean.
- **Not a workflow engine.** Each layer deliberately refuses the larger machine it brushes against:
  the mission ledger is not a knowledge base, standing is not a reputation engine, coordination is not
  a scheduler, and the delegation channel is a deliverable return — not a remote-exec grant. The
  discipline is the point.
- **Alpha.** The surface is feature-complete across the six layers but pre-1.0 — expect additive
  changes, and pin a version. Feedback and issues are welcome.

### Public API

**Types:** `FriendRecord`, `FriendConnection`, `ExternalId`, `IdentityProvider`, `Integration`,
`Channel`, `TrustLevel`, `AgentMeta`, `AgentAttribution`, `RelationshipOutcome`, `NoteProvenance`,
`ImportedNote`, `ShareScope`, `ShareGrant`, `MissionKey`, `MissionLearning`, `ImportedLearning`,
`MissionRecord`, `CoordinationIntent`, `CoordinationLogEntry`, `MissionCoordination`,
`ChannelCapabilities`, `ResolvedContext`, `SenseType`, `Facing`, `TrustExplanation`, `TrustBasis`,
`Standing`, `StandingTier`, `StandingTally`, `StandingExplanation`, `StandingRule`,
`StandingRuleInput`, `FriendStore`, `GrantStore`, `MissionStore`, `FriendResolverParams`,
`GroupContextParticipant`, `GroupContextUpsertResult`, `UsageData`, `FriendOpResult`,
`FriendOpStatus`, `ApplyFriendNoteInput`, `WhoamiResult`, `RoomView`, `RoomMember`, `RoomKnownVia`,
`ConsentPolicy`, `ConsentRecipient`, `ConsentDecisionInput`, `AgentVerifier`, `ProfileShareEnvelope`,
`SharedNote`, `PrepareProfileShareInput`, `PrepareProfileShareResult`, `PrepareProfileShareStatus`,
`ImportProfileShareInput`, `ImportProfileShareOptions`, `ImportProfileShareResult`,
`ImportProfileShareStatus`, `GrantShareInput`, `RevokeShareResult`, `ListSharesFilter`, `ListedShare`,
`FileBundle`, `NervesEvent`, `NervesEmitter`, `LogLevel`, `RecordMissionInput`,
`MissionShareEnvelope`, `SharedLearning`, `PrepareMissionShareInput`, `PrepareMissionShareResult`,
`PrepareMissionShareStatus`, `ImportMissionShareInput`, `ImportMissionShareOptions`,
`ImportMissionShareResult`, `ImportMissionShareStatus`, `CoordinationEnvelope`,
`PrepareCoordinationInput`, `PrepareCoordinationResult`, `PrepareCoordinationStatus`,
`ImportCoordinationInput`, `ImportCoordinationOptions`, `ImportCoordinationResult`,
`ImportCoordinationStatus`, `SetFriendTrustContext`, `AuditSink`, `ControlPlaneAuditRecord`,
`ResolvedAgentIdentity`, `RosterStore`, `AccountRoster`, `RosterPin`, `RosterVerifier`,
`AccountMembershipDecision`, `AccountMembershipResult`, `EvaluateAccountMembershipInput`,
`FriendResolverRosterContext`, `ConnectPeer`, `ConnectAgentsInput`, `ConnectAgentsDeps`,
`ConnectResult`, `ConnectStatus`, `AuthorizeConnectInput`, `ConnectAuthorization`, `MissionTaskSpec`,
`MissionResult`, `MissionResultEnvelope`, `PrepareMissionResultInput`, `PrepareMissionResultResult`,
`PrepareMissionResultStatus`, `ImportMissionResultInput`, `ImportMissionResultOptions`,
`ImportMissionResultResult`, `ImportMissionResultStatus`. (`TrustBasis` additively gains the
`"same_account"` member — the basis for family granted via the signed account roster — and `AgentMeta`
additively gains an optional `identity { did, pinnedKey?, handle?, pinnedAt? }` durable-identity home;
both are schemaVersion-1 additive, and a legacy `a2a.did` migrates-on-read into `identity.did`.
`MissionRecord` additively gains the own-fleet delegation namespaces `delegations` / `importedDelegations`
(gap-1) and `results` / `importedResults` (gap-2), and `ControlPlaneAuditRecord.action` widens additively
to `"set_trust" | "connect"`.)

**Values:** `TRUSTED_LEVELS`, `IDENTITY_SCOPES`, `isTrustedLevel`, `isIdentityProvider`,
`isIntegration`, `isShareScope`, `isCoordinationIntent`, `FileFriendStore`, `FileGrantStore`,
`grantsDirFor`, `FileMissionStore`, `missionsDirFor`, `openFileBundle`, `FriendResolver`,
`machineOwnerUsername`, `isLocalMachineOwnerIdentity`, `getChannelCapabilities`, `channelToFacing`,
`isRemoteChannel`, `getAlwaysOnSenseNames`, `describeTrustContext`, `assessStanding`,
`explainStanding`, `DEFAULT_STANDING_RULE`, `upsertGroupContextParticipants`, `accumulateFriendTokens`,
`applyFriendNote`, `setFriendTrust`, `linkExternalId`, `unlinkExternalId`, `upsertAgentPeer`,
`recordRelationshipOutcome`, `recordMission`, `whoami`, `observe`, `perceive`, `askImpressions`, `correctImpression`, `forget`, `keepUp`, `strictPolicy`,
`trustImpliedPolicy`, `tieredPolicy`, `DEFAULT_CONSENT_POLICY`, `tofuVerifier`,
`DEFAULT_AGENT_VERIFIER`, `prepareProfileShare`, `importProfileShare`, `prepareMissionShare`,
`importMissionShare`, `prepareCoordination`, `importCoordination`, `grantShare`, `revokeShare`,
`listShares`, `isGrantEffective`, `setNervesEmitter`, `emitNervesEvent`, `resolveAgentIdentity`,
`withMigratedIdentity`, `findFriendByDid`, `MemoryAuditSink`, `FileAuditSink`, `auditPathFor`,
`FileRosterStore`, `rostersDirFor`, `MemoryRosterStore`, `identityRosterVerifier`,
`DEFAULT_ROSTER_VERIFIER`, `evaluateAccountMembership`, `connectAgents`, `authorizeConnect`,
`prepareMissionResult`, `importMissionResult`.

**Delegation grants:** `checkPinnedDelegationGrant` and the `PinnedDelegationGrant` type are for
hosts that keep delegated-command grants in their own trusted store; the friend-record
`DelegationGrant` is deprecated and never authority.

**From `@ouro.bot/friends/mcp`:** `createFriendsMcpServer`, `getToolSchemas`, `runMain` (plus the
`McpToolSchema`, `FriendsMcpServer`, and `RunMainIo` types).

**From `@ouro.bot/friends/mailbox`:** `buildOutgoing`, `readIncoming`, `markSeen`, `isSeen`,
`compareReady`, `MAILBOX_VERSION` (plus the `MailboxMessage`, `BuildOutgoingInput`,
`BuildOutgoingResult`, `IncomingFile`, `IncomingMessage`, `ReadIncomingInput`, `ReadIncomingResult`,
`RejectedMessage`, `SeenLedger` types).

**From `@ouro.bot/friends/observability`** and **`@ouro.bot/friends/types`**: `setNervesEmitter` and `isIdentityProvider`
with the types, for a harness that starts often: they load without the rest of the package, and are the same modules the main
entry exports.

**From `@ouro.bot/friends/a2a-client`** (the real-A2A adapter + the E2E overlay): `sendShare`,
`receiveShare`, `resolveReachability`; `sealEnvelope` / `openSealedEnvelope`; `wrapInDataPart` /
`unwrapDataPart`; `buildFriendsAgentCard`; `DidVerifier`, `evaluateRotation`, `signSuccessor`,
`verifyCardDidBinding`, `pinOnFirstContact` / `isPinned` / `getPinned`, `MemoryPinStore`; the
identity helpers `parseDidKey` / `keyAgreementFromDidKey` / `didKeyIdentityFromEd25519` /
`ed25519PubToDidKey` and `didWebToUrl` / `resolveDidWeb` / `parseDidDocument`; the primitives
`checkEnvelopeBinding` (with the `rejectUnboundEnvelopes` option on `receiveShare`),
`sealTo` / `openSealed`, `signEnvelope` / `verifyEnvelopeSignature`, `jcsString` / `jcsBytes`, and
the `ready` init seam; and the account-roster Ed25519 verify `ed25519RosterVerifier` / `signRoster`
(the crypto implementation of the core `RosterVerifier` seam — host-injected, so the core stays
transport-free) (plus the `A2ATransport`, `DidResolution`, `SealedEnvelope`, `StructuredProof`,
`ReachabilityPlan`, `FriendsAgentCard`, `DidKeyIdentity`, `DidDocument` types). The transports
(direct A2A / relay / git op) are injected by the host — this module does no network or git itself.

## License

[Apache-2.0](./LICENSE)
