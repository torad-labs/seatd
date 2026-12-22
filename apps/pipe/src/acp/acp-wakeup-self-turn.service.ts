import type { WakeupTranscriptStep } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { backgroundedToolOf } from "./acp-open-tools.policy.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import { discardSelfTurnAttempt } from "./acp-turn-discard.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import { replyTailOf, textPastStep } from "./acp-turn-reply.policy.ts";
import { plannerUpdatesOf, toolResultUpdateOf } from "./acp-wakeup.policy.ts";
import { releaseOwedReply } from "./acp-wakeup-acp-lines.service.ts";
import { noteBackgroundTask, type ToolResultStep } from "./acp-wakeup-background.service.ts";
import { pastRecentTurn } from "./acp-wakeup-copies.service.ts";
import type { TaskReports } from "./acp-wakeup-reports.service.ts";
import {
  armAcpIdleTimer,
  clearAcpIdleTimer,
  clearRecentTurnDedup,
  closeSelfTurn,
  openSelfTurn,
  settleOpenAcpTool,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * A step of `agy`'s transcript read outside the person's turn (`acp-wakeup.service.ts`): it is drawn as a turn `agy`
 * began on its own, from the transcript, or, when `agy` began that turn over ACP, it settles what ACP left open and
 * its reply ends the turn.
 */

const SYNTHETIC_DONE_STEP: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }> = {
  kind: "tool_result",
  status: "DONE",
  content: "",
  backgroundTaskId: undefined,
  backgroundDescription: undefined,
};

/** What of a reply the transcript recorded ACP has not drawn in this turn: none of it, its rest, or all of it. */
function undrawnOf(drawn: string, content: string): string {
  const said = drawn.trim();
  if (said.length === 0) {
    return content;
  }
  const tail = replyTailOf(said, content);
  if (tail.length > 0 || content.trim() === said || said.endsWith(content.trim())) {
    return tail;
  }
  return content;
}

/** A planner step of a turn `agy` began on its own over ACP: its reply, a step with no tool calls, ends that turn. */
function readSelfTurnPlannerStep(
  state: WakeupState,
  live: LiveSession,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  if (step.isDiscarded === true) {
    discardSelfTurnAttempt(state);
    return;
  }
  if (step.toolCalls.length > 0) {
    // What ACP said of this step is its own; the turn's reply, which ends it, is what it says after.
    state.acpStepText = textPastStep(state.acpStepText, step.content);
    return;
  }
  for (const toolCallId of [...state.openAcpTools.keys()]) {
    settleOpenAcpTool(state, live, toolCallId, SYNTHETIC_DONE_STEP);
  }
  const undrawn = undrawnOf(state.acpTurnText, step.content);
  if (!state.hasAcpTextOutput && undrawn.trim().length > 0) {
    live.drawer.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: undrawn } });
    state.acpStepText = step.content;
    state.hasAcpTextOutput = true;
  }
  closeSelfTurn(state, "end_turn");
}

function handleAcpTranscriptStep(state: WakeupState, reports: TaskReports, step: WakeupTranscriptStep): void {
  const { live } = state.session;
  if (live === undefined) {
    return;
  }
  if (step.kind === "tool_result") {
    if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      // The call the task is known to be of settles, and no other; with none known, the one open command.
      const backgrounded = backgroundedToolOf(
        state.openAcpTools,
        step.backgroundDescription,
        live.drawer.callOfTask(step.backgroundTaskId),
      );
      noteBackgroundTask(reports, live, { step, origin: backgrounded });
      if (backgrounded !== undefined) {
        settleOpenAcpTool(state, live, backgrounded, step);
        armAcpIdleTimer(state);
      }
    }
    return;
  }
  if (step.kind !== "planner") {
    return;
  }
  // The read separates the ended turn's words from this call's reply. If the read
  // came after the words, they could still be a late copy: keep the normal dedup.
  if (
    state.hasReadBeforeOwnText === true &&
    step.toolCalls.length === 0 &&
    state.hasAcpTextOutput &&
    state.acpStepText.trim() === step.content.trim() &&
    step.isDiscarded !== true
  ) {
    clearRecentTurnDedup(state);
  }
  state.hasReadBeforeOwnText = false;
  const unseen = pastRecentTurn(state, step);
  if (unseen !== undefined) {
    readSelfTurnPlannerStep(state, live, unseen);
  }
}

function handleTranscriptPlanner(
  state: WakeupState,
  reports: TaskReports,
  read: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  // While agy holds or cancels a prompt it streams over ACP; the transcript step would draw it twice.
  if (isPromptHeld(state.session) || state.session.steer.cancellingPrompt !== undefined) {
    return;
  }
  if (read.isDiscarded === true) {
    discardSelfTurnAttempt(state);
    return;
  }
  const step = pastRecentTurn(state, read);
  if (step === undefined) {
    return;
  }
  // A turn begins: nothing ACP owed survives it, and what was withheld as its start opens it over ACP.
  if (releaseOwedReply(state)) {
    handleAcpTranscriptStep(state, reports, step);
    return;
  }
  const live = openSelfTurn(state, "transcript");
  if (live === undefined) {
    return;
  }
  // A step that stands ends the wait a thrown-away attempt began.
  clearAcpIdleTimer(state);
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  const projected = plannerUpdatesOf(step, () => `wakeup_${state.session.deps.uuid()}`);
  state.pendingTranscriptTools.push(...projected.toolCallIds);
  for (const update of projected.updates) {
    live.drawer.onUpdate(update);
  }
  if (step.toolCalls.length === 0) {
    closeSelfTurn(state, "end_turn");
  }
}

function handleTranscriptToolResult(state: WakeupState, reports: TaskReports, step: ToolResultStep): void {
  const { live } = state.session;
  if (live === undefined || state.selfTurnSource !== "transcript") {
    return;
  }
  const toolCallId = state.pendingTranscriptTools.shift();
  // The paired card still holds its task until `onUpdate` ends it, which is what the background task inherits.
  noteBackgroundTask(reports, live, { step, origin: toolCallId });
  if (toolCallId !== undefined) {
    live.drawer.onUpdate(toolResultUpdateOf(toolCallId, step));
  }
}

/** A transcript step outside the person's turn, read into the turn `agy` began on its own. */
function readSelfTurnStep(state: WakeupState, reports: TaskReports, step: WakeupTranscriptStep): void {
  if (state.selfTurnSource === "acp") {
    handleAcpTranscriptStep(state, reports, step);
    return;
  }
  // A prompt read late may be one already answered: the record of what its turn drew is still awaited, so it is read
  // past without ending that wait.
  if (step.kind === "planner") {
    handleTranscriptPlanner(state, reports, step);
  } else if (step.kind === "tool_result") {
    handleTranscriptToolResult(state, reports, step);
  }
}

export { readSelfTurnStep };
