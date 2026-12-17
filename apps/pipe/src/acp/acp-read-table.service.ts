import type { LiveSession } from "./acp-open.service.ts";
import { createPromptReads, type SentPrompt } from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Whose prompts the read table (`acp-prompt-reads.policy.ts`) holds: one `agy`'s, the one being given a prompt. A new
 * `agy` starts it empty, before its first prompt, so nothing an `agy` before it was given can be matched to its reads,
 * nor make a later message with the same words ambiguous. A message the lost one had not read is given to the new one
 * again in a prompt of its own (`settleSteersAtTurnEnd`, `joinUnreadSteers`), and that prompt is what the table holds
 * for it. Whether an `agy` resuming the conversation also reads the copies the lost one kept is not known: they are
 * kept apart (`lostCopies`), with those of every `agy` lost before it on the conversation that it never read, so a read
 * of one counts only for a message this `agy` was given again, read with it (`withUnnamedRead`).
 */

/** Makes the read table `live`'s `agy`'s before it is given a prompt. */
function startReadsOf(state: AcpSessionState, live: LiveSession): void {
  const { steer } = state;
  const owner = steer.readsOf;
  if (owner?.connection === live.connection) {
    return;
  }
  const isSameConversation = owner?.conversation === live.acpSessionId;
  let lost: SentPrompt[] = [];
  if (isSameConversation) {
    lost = [...steer.lostCopies, ...steer.reads.sent];
  }
  steer.lostCopies = lost;
  steer.reads = createPromptReads();
  steer.parked = [];
  steer.readsOf = { connection: live.connection, conversation: live.acpSessionId };
}

export { startReadsOf };
