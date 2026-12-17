import type { WakeupTranscriptStep } from "./acp.types.ts";
import { observePromptRead } from "./acp-inbox-cancel.service.ts";
import { withdrawReadSteer } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { createPromptReads } from "./acp-prompt-reads.policy.ts";
import { noteJoinedRead, noteSteerRead } from "./acp-steer-read.service.ts";
import { chatQuestionReadOf } from "./acp-wakeup.policy.ts";
import { releaseOwedReply } from "./acp-wakeup-acp-lines.service.ts";
import {
  clearAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * Which conversation's transcript the bridge is watching, and which of its steps are new. Both belong to one `agy`
 * conversation: another one counts its steps from the start again and holds none of the prompts given before it.
 * A step is also read for one connection, the one whose `agy` wrote it, so what a step says of that connection's
 * rows is told with the conversation and connection it was read for (`observeStepRead`).
 */

/** The connection each coordinator's transcript is watched for, by its own name (`AcpConnection.generation`). */
const watchedGenerations = new WeakMap<WakeupState, string | undefined>();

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
    // Only this conversation's prompts can be read. An `agy` that resumes the same one still holds, on disk, what the
    // one before it was given and had not read, and reads it with its next prompt (agy 1.5.32), so that is kept.
    state.session.steer.reads = createPromptReads();
    state.session.steer.parked = [];
  }
  watchedGenerations.set(state, live.connection.generation);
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

/** Reads what `agy` wrote while the person's turn ran, as part of that turn, and watches on from there. */
async function resumeWatcher(state: WakeupState): Promise<void> {
  state.isResumingTurn = true;
  try {
    await state.watcher?.resumeFromEnd();
  } finally {
    state.isResumingTurn = false;
  }
}

/** Closes any active unsolicited self-turn and stops the wakeup watcher and timers when `agy` dies. */
function detachLiveWakeup(state: WakeupState): void {
  clearReplySettleTimer(state);
  clearAcpIdleTimer(state);
  state.recentTurnDedup = undefined;
  // What was withheld as the start of a reply ACP owed is the last `agy` said: it is shown, in a turn that ends here.
  releaseOwedReply(state);
  closeSelfTurn(state, "end_turn", { shouldKick: false });
  state.watcher?.stop();
  state.watcher = undefined;
}

/**
 * Records prompt reads and parent-transcript subagent spawns observed on any transcript step. A spawn's
 * acknowledgement goes to the drawer with the whole of where it was read: the conversation whose transcript holds
 * it, the connection that transcript was watched for, and its step. The drawer binds on nothing less
 * (`acp-subagent-join.policy.ts`).
 */
function observeStepRead(state: WakeupState, step: WakeupTranscriptStep): string | undefined {
  let seen: ReturnType<typeof observePromptRead> | undefined;
  if (step.kind === "user_input") {
    seen = observePromptRead(state.session, step);
  } else if (step.kind === "tool_result") {
    if (step.subagentConversationId !== undefined) {
      state.session.live?.drawer.bindTranscriptSubagent({
        parentConversationId: state.watchedConversation,
        generation: watchedGenerations.get(state),
        stepIndex: step.stepIndex,
        conversationId: step.subagentConversationId,
      });
    }
    const chatRead = chatQuestionReadOf(step);
    if (chatRead !== undefined) {
      seen = observePromptRead(state.session, chatRead);
    }
  }
  const readPrompt = seen?.read;
  if (readPrompt !== undefined) {
    withdrawReadSteer(state.session, readPrompt);
    noteSteerRead(state.session, readPrompt);
  }
  noteJoinedRead(state.session, seen?.joined ?? []);
  return readPrompt;
}

export { detachLiveWakeup, isStaleStepIndex, observeStepRead, resumeWatcher, watchConversation };
