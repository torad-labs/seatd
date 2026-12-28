import { isInboxEntry } from "./acp-inbox-cancel.service.ts";
import { putBackInQueue } from "./acp-scheduler.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isPersonsMessage } from "./acp-stop-unsent.service.ts";
import { omitPrompt } from "./acp-turn-end.service.ts";
import { takeUnshownSteer } from "./acp-turn-prompt.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/** A message the turn ended before `agy` was given, as it waits again: one shown as it was sent is not shown again. */
function waitingAgain(state: AcpSessionState, entry: QueuedUserAction): QueuedUserAction {
  if (takeUnshownSteer(state.steer, entry)) {
    return entry;
  }
  return { ...entry, isQueued: false, isReplayed: true };
}

/**
 * Send now and withdrawal can still reach a steer until the hook takes it. Claim it before changing
 * any records. The old turn's shared answer must never give this message back a second time.
 */
function recallWaitingSteer(state: AcpSessionState, uuid: string, action: "withdraw" | "now"): void {
  const { steer } = state;
  let prompt = steer.activePrompt;
  while (prompt !== undefined && prompt.uuid !== uuid) {
    prompt = prompt.previous;
  }
  if (prompt?.steer === undefined) {
    return;
  }
  // Inbox Send now is a withdrawal followed by a fresh priority line from the daemon.
  const isInbox = isInboxEntry(prompt.steer);
  if (!(isPersonsMessage(prompt.steer) || (isInbox && action === "withdraw"))) {
    return;
  }
  if (state.live?.connection.recallSteer?.(uuid) !== true) {
    return;
  }
  if (isInbox) {
    steer.inboxPrompts.delete(uuid);
  }
  const entry = waitingAgain(state, prompt.steer);
  prompt.steer = undefined;
  omitPrompt(steer, prompt);
  steer.unreadPrompts = steer.unreadPrompts.filter((other) => other !== uuid);
  steer.reads = { sent: steer.reads.sent.filter((sent) => sent.uuid !== uuid) };
  state.interaction.requeue(uuid, "given back");
  // Already admitted before the remaining queue, including any later settings change.
  putBackInQueue(state, entry, { at: 0 });
}

export { recallWaitingSteer, waitingAgain };
