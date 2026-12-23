import type { WakeupTranscriptStep } from "./acp.types.ts";
import { observePromptRead } from "./acp-inbox-cancel.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { drawDrop } from "./acp-session-notices.service.ts";
import { noteJoinedRead, noteSteerRead } from "./acp-steer-read.service.ts";
import { chatQuestionReadOf } from "./acp-wakeup.policy.ts";
import { releaseOwedReply } from "./acp-wakeup-acp-lines.service.ts";
import {
  clearAcpIdleTimer,
  clearRecentTurnDedup,
  clearReplySettleTimer,
  closeSelfTurn,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * Which conversation's transcript the bridge is watching, and which of its steps are new. Both belong to one `agy`
 * conversation: another one counts its steps from the start again. Whether an `agy`'s reads can be seen is known once
 * its transcript shows a read of one of its own prompts (`isAgyWatched`). The prompts a read is matched to are one
 * `agy`'s (`acp-read-table.service.ts`).
 * A step is also read for one connection, the one whose `agy` wrote it, so what a step says of that connection's
 * rows is told with the conversation and connection it was read for (`observeStepRead`).
 */

/** The connection each coordinator's transcript is watched for, by its own name (`AcpConnection.generation`). */
const watchedGenerations = new WeakMap<WakeupState, string | undefined>();

/** The `agy` connection each coordinator's transcript is watched for. */
const watchedConnections = new WeakMap<WakeupState, LiveSession["connection"]>();

/** Watches the live conversation's transcript in place of whichever one was watched before. */
function watchConversation(
  state: WakeupState,
  live: LiveSession,
  onStep: (step: WakeupTranscriptStep) => void,
): void {
  state.watcher?.stop();
  // Whether this `agy`'s own reads can be seen is known once a step of its transcript is read, whatever the one before
  // it showed: an `agy` started again may write its transcript elsewhere. Told by the connection itself, as one
  // started with no launch witness has no generation to tell it by.
  if (watchedConnections.get(state) !== live.connection) {
    state.session.steer.isAgyWatched = false;
  }
  watchedConnections.set(state, live.connection);
  if (state.watchedConversation !== live.acpSessionId) {
    // Counted against the old conversation's steps, every early step of this one would look already seen.
    state.lastSeenStepIndex = undefined;
    state.watchedConversation = live.acpSessionId;
    state.session.steer.isAgyWatched = false;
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
  // The notice kept back in a turn cut off here is shown now: Desktop takes it only while this `agy` is the live one.
  drawDrop(state.session);
  clearReplySettleTimer(state);
  clearAcpIdleTimer(state);
  clearRecentTurnDedup(state);
  state.pendingPostTurnEvents.length = 0;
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
  if (step.kind === "planner" && (state.session.isTurnRunning || state.session.isFinalizingTurn)) {
    state.session.steer.isPlannerCancelled = step.isCancelled === true;
  }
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
  // A message waiting to be given again that `agy` read after all is withdrawn as it is shown (`noteSteerRead`).
  noteSteerRead(state.session, readPrompt);
  noteJoinedRead(state.session, seen?.joined ?? []);
  if (
    readPrompt !== undefined &&
    state.selfTurnSource === "acp" &&
    state.openAcpTools.size > 0 &&
    state.acpTurnText.length === 0
  ) {
    state.hasReadBeforeOwnText = true;
  }
  return readPrompt;
}

export { detachLiveWakeup, isStaleStepIndex, observeStepRead, resumeWatcher, watchConversation };
