import type { WakeupTranscriptStep } from "./acp.types.ts";
import { backgroundedToolOf } from "./acp-open-tools.policy.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import { discardSelfTurnAttempt } from "./acp-turn-discard.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import { textPastStep } from "./acp-turn-reply.policy.ts";
import { noteBackgroundTask, type ToolResultStep } from "./acp-wakeup-background.service.ts";
import { pastRecentTurn } from "./acp-wakeup-copies.service.ts";
import { releaseOwedReply } from "./acp-wakeup-lines.service.ts";
import { endAtToldReply } from "./acp-wakeup-own-state.service.ts";
import type { TaskReports } from "./acp-wakeup-reports.service.ts";
import {
  armIdleTimer,
  clearRecentTurnDedup,
  settleOwnTool,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * A step of `agy`'s transcript read outside the person's turn (`acp-wakeup.service.ts`). The driver tells all `agy`
 * does in a turn it began on its own, and alone draws it: the transcript may be read before the driver tells the same
 * step, and drawn from both it would show twice. The steps say when that turn is over: its reply, a step with no tool
 * calls, ends it once the driver has told all of it.
 */

type PlannerStep = Extract<WakeupTranscriptStep, { readonly kind: "planner" }>;

/**
 * A planner step no ended turn drew whole: the driver told it, or tells it next. It may record what turns that ended
 * at a pause told `earlier` with what this one told.
 */
function readOwnPlannerStep(state: WakeupState, step: PlannerStep, earlier: string): void {
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  if (step.toolCalls.length > 0) {
    // What the driver said of this step is its own; the turn's reply, which ends it, is what it says after.
    state.ownStepText = textPastStep(state.ownStepText, step.content);
    return;
  }
  state.awaitedReply = step.content;
  state.ownTurnText = `${earlier}${state.ownTurnText}`;
  endAtToldReply(state);
}

function handleTranscriptPlanner(state: WakeupState, step: PlannerStep): void {
  // While agy holds or cancels a prompt, its lines are that prompt's.
  const isOthers = isPromptHeld(state.session) || state.session.steer.cancellingPrompt !== undefined;
  if (state.selfTurnSource !== "driver" && isOthers) {
    // A recorded step, of calls or a reply, advances the transcript even before the driver opens its own turn.
    // Consume the prior words without drawing them, or a later reply that says some of them is read as their record:
    // it is lost, and never ends the turn of `agy`'s own it replies in.
    if (step.isDiscarded !== true && isPromptHeld(state.session)) {
      pastRecentTurn(state, step);
    }
    return;
  }
  // The read separates the ended turn's words from this call's reply. If the read
  // came after the words, they could still be a late copy: keep the normal dedup.
  if (
    state.selfTurnSource === "driver" &&
    state.hasReadBeforeOwnText === true &&
    step.toolCalls.length === 0 &&
    state.hasOwnText &&
    state.ownStepText.trim() === step.content.trim() &&
    step.isDiscarded !== true
  ) {
    clearRecentTurnDedup(state);
  }
  state.hasReadBeforeOwnText = false;
  if (step.isDiscarded === true && state.selfTurnSource !== "driver") {
    discardSelfTurnAttempt(state);
    return;
  }
  const earlier = state.recentTurnDedup ?? "";
  const unseen = pastRecentTurn(state, step);
  if (unseen?.isDiscarded === true) {
    discardSelfTurnAttempt(state);
  } else if (unseen !== undefined) {
    // Nothing the driver owed survives a new step of `agy`'s own: what was withheld as its start is drawn.
    releaseOwedReply(state);
    readOwnPlannerStep(state, unseen, earlier);
  }
}

function handleTranscriptToolResult(state: WakeupState, reports: TaskReports, step: ToolResultStep): void {
  const { live } = state.session;
  if (live === undefined || step.status !== "RUNNING" || step.backgroundTaskId === undefined) {
    return;
  }
  // The call the task is known to be of settles, and no other; with none known, the one open command.
  const backgrounded = backgroundedToolOf(
    state.openOwnTools,
    step.backgroundDescription,
    live.drawer.callOfTask(step.backgroundTaskId),
  );
  noteBackgroundTask(reports, live, { step, origin: backgrounded });
  if (backgrounded !== undefined) {
    settleOwnTool(state, live, backgrounded, step);
    armIdleTimer(state);
  }
}

/** A transcript step outside the person's turn, read into the turn `agy` began on its own. */
function readSelfTurnStep(state: WakeupState, reports: TaskReports, step: WakeupTranscriptStep): void {
  // A prompt read late may be one already answered: the record of what its turn drew is still awaited, so it is read
  // past without ending that wait.
  if (step.kind === "planner") {
    handleTranscriptPlanner(state, step);
  } else if (step.kind === "tool_result") {
    handleTranscriptToolResult(state, reports, step);
  }
}

export { readSelfTurnStep };
