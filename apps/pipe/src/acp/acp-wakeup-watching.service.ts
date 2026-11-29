import type { WakeupTranscriptStep } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { createPromptReads } from "./acp-prompt-reads.policy.ts";
import type { WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * Which conversation's transcript the bridge is watching, and which of its steps are new. Both belong to one `agy`
 * conversation: another one counts its steps from the start again and holds none of the prompts given before it.
 */

/** Watches the live conversation's transcript in place of whichever one was watched before. */
function watchConversation(
  state: WakeupState,
  live: LiveSession,
  onStep: (step: WakeupTranscriptStep) => void,
): void {
  state.watcher?.stop();
  if (state.watchedConversation !== live.acpSessionId) {
    // Counted against the old conversation's steps, every early step of this one would look already seen.
    state.lastSeenStepIndex = undefined;
    state.watchedConversation = live.acpSessionId;
  }
  // A prompt given to an `agy` that is gone will not be read: only this conversation's prompts can be.
  state.session.steer.reads = createPromptReads();
  state.watcher = state.session.deps.wakeupWatch?.watch({ agySessionId: live.acpSessionId, onStep });
}

/** True for a step the watcher has delivered before, which a replaced or rewritten transcript makes it read again. */
function isStaleStepIndex(state: WakeupState, stepIndex: number | undefined): boolean {
  if (stepIndex === undefined) {
    return false;
  }
  if (state.lastSeenStepIndex !== undefined && stepIndex <= state.lastSeenStepIndex) {
    return true;
  }
  state.lastSeenStepIndex = stepIndex;
  return false;
}

export { isStaleStepIndex, watchConversation };
