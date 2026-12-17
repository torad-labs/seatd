import type { WakeupTranscriptStep } from "./acp.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { backgroundedToolOf } from "./acp-open-tools.policy.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import { discardSelfTurnAttempt } from "./acp-turn-discard.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import { replyTailOf, textPastStep } from "./acp-turn-reply.policy.ts";
import { plannerUpdatesOf, toolResultUpdateOf } from "./acp-wakeup.policy.ts";
import { noteBackgroundTask, type ToolResultStep } from "./acp-wakeup-background.service.ts";
import { awaitReplyCopy, pastRecentTurn } from "./acp-wakeup-copies.service.ts";
import { drawHeldAcp } from "./acp-wakeup-held-acp.service.ts";
import type { TaskReports } from "./acp-wakeup-reports.service.ts";
import {
  armAcpIdleTimer,
  clearAcpIdleTimer,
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
    // ACP may still stream this reply after the turn ended: that copy is a repeat. A thought after it is new work.
    expectLateReply(state, { content: undrawn, thinking: "" });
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
  const unseen = pastRecentTurn(state, step);
  if (unseen !== undefined) {
    readSelfTurnPlannerStep(state, live, unseen);
  }
}

/** A reply the transcript drew, which ACP may still stream after its turn ended; its thought too, when drawn. */
function expectLateReply(
  state: WakeupState,
  step: { readonly content: string; readonly thinking: string },
): void {
  awaitReplyCopy(state, step.content, { prompt: undefined, isThoughtDrawn: step.thinking.trim().length > 0 });
}

/**
 * A step read outside a turn while `agy` holds a prompt, before ACP said anything of it. `agy` streams that prompt's
 * work over ACP, and the step would draw it twice, so ACP draws it when it comes: true when the step is left to it. A
 * reply is drawn from the step, which ends the turn, and ACP's lagging stream of it is known as the repeat.
 */
function isLeftToAcp(
  state: WakeupState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): boolean {
  if (step.toolCalls.length > 0) {
    state.isTranscriptAhead = true;
    return true;
  }
  state.isTranscriptAhead = false;
  expectLateReply(state, step);
  return false;
}

function handleTranscriptPlanner(
  state: WakeupState,
  reports: TaskReports,
  read: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  if (state.session.steer.cancellingPrompt !== undefined) {
    return;
  }
  const isHeld = isPromptHeld(state.session);
  if (read.isDiscarded === true) {
    // An attempt ACP streamed first is `agy` at work: the turn shows what it said and waits for the next try.
    const isDrawn = drawHeldAcp(state);
    if (!isHeld || isDrawn) {
      discardSelfTurnAttempt(state);
    }
    return;
  }
  const step = pastRecentTurn(state, read);
  if (step === undefined) {
    return;
  }
  // `agy` is at work on its own, and ACP said something of it first: the turn is drawn from that, live.
  if (drawHeldAcp(state)) {
    handleAcpTranscriptStep(state, reports, step);
    return;
  }
  if (isHeld && isLeftToAcp(state, step)) {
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
    // ACP's late copy of what the transcript drew here, its reply and any thinking, is a repeat.
    expectLateReply(state, step);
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
  if (step.kind === "user_input") {
    // A prompt read late may be one already answered: the reply the transcript has yet to record is still awaited.
    state.isTranscriptAhead = false;
  } else if (step.kind === "planner") {
    handleTranscriptPlanner(state, reports, step);
  } else if (step.kind === "tool_result") {
    handleTranscriptToolResult(state, reports, step);
  }
}

export { readSelfTurnStep };
