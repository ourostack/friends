// Authenticates an inbound envelope for the MCP import tools. The sender is whoever
// SIGNED the envelope (a self-certifying did:key), never whoever the caller says it
// is, and the trust the sender is held at comes from the store, never from the caller.
import { DidVerifier } from "../a2a-client/did-verifier"
import { parseDidKey } from "../a2a-client/did-key"
import { parseProof } from "../a2a-client/sign"
import { ready } from "../a2a-client/sodium"
import type { AgentVerifier } from "../verifier"
import type { FriendStore } from "../store"
import type { TrustLevel } from "../types"

export type ImportAuthResult =
  | { ok: true; fromAgentId: string; trustOfSource: TrustLevel; verifier: AgentVerifier }
  | { ok: false; message: string }

export async function authenticateImport(
  store: FriendStore,
  envelope: { proof?: unknown },
  claimedFromAgentId?: string,
): Promise<ImportAuthResult> {
  const proof = typeof envelope.proof === "string" ? parseProof(envelope.proof) : null
  const signerDid = proof && typeof proof.signerDid === "string" ? proof.signerDid : ""
  const key = signerDid === "" ? null : parseDidKey(signerDid)
  if (!key) {
    return { ok: false, message: "the envelope must carry a signature from a did:key sender; unsigned or unverifiable envelopes are not imported" }
  }
  if (claimedFromAgentId !== undefined && claimedFromAgentId !== "" && claimedFromAgentId !== signerDid) {
    return { ok: false, message: "fromAgentId does not match the agent that signed the envelope" }
  }
  const verifier = new DidVerifier({
    sodium: await ready(),
    pinnedEd25519Pub: key.ed25519Pub,
    pinnedDid: signerDid,
    envelope,
  })
  if (!verifier.verify(signerDid, envelope.proof as string)) {
    return { ok: false, message: "the envelope signature did not verify" }
  }
  const known = await store.findByExternalId("a2a-agent", signerDid)
  return { ok: true, fromAgentId: signerDid, trustOfSource: known?.trustLevel ?? "stranger", verifier }
}
