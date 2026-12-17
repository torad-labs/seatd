import type { WakeupTranscriptStep } from "./acp.types.ts";
import { isEveryCallAnnounced, isOnlyBackgroundOpen } from "./acp-background-calls.policy.ts";
import { backgroundedToolOf, firstLineOf, isScheduleDescription } from "./acp-open-tools.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { showSteered } from "./acp-turn-prompt.service.ts";
import type { BackgroundedStep } from "./acp-turn-steer.types.ts";
import { toolResultUpdateOf } from "./acp-wakeup.policy.ts";

/*
 * The commands of a person's turn that `agy` sends to the background, as its transcript and its ACP stream tell them
 * in whatever order they arrive (`acp-background-calls.policy.ts`). A result's call is settled only when it is known:
 * the call the task is tied to, or the one command open once no call of the turn is still to be announced. A task
 * the launch witness ties to a call not yet announced settles that call as it is announced. Any other is counted, so
 * the turn still ends at `agy`'s reply when only such tasks hold its prompt open (`acp-turn-end.service.ts`).
 */

/** True when everything still open in the running turn is a command `agy` reports as a running background task. */
function isTurnOnlyBackground(state: AcpSessionState): boolean {
  return isOnlyBackgroundOpen(state.steer.openForegroundTools, state.steer.background);
}

/** The turn may end at `agy`'s reply now: the reply, if it was given, is looked at again. */
function noteIfOnlyBackground(state: AcpSessionState): void {
  if (isTurnOnlyBackground(state)) {
    state.wakeup?.onTurnReadyToEnd();
  }
}

/** The call the launch witness ties a task to, while `agy` has not announced that call in the turn. */
function awaitedCallOf(state: AcpSessionState, taskName: string): string | undefined {
  const witnessed = state.live?.connection.bindings?.callOf(taskName);
  if (witnessed === undefined || witnessed === "ambiguous" || witnessed === "unreadable") {
    return undefined;
  }
  const isKnown = state.live?.drawer.callOfTask(taskName) !== undefined;
  if (isKnown || state.steer.background.announced.has(witnessed)) {
    return undefined;
  }
  return witnessed;
}

/**
 * The open call a result says went to the background: the one its task is tied to; with none, the one open command,
 * and that only once every call of the turn is announced, since its own call may be still to come. A task whose
 * call the witness names and `agy` has not announced settles no other.
 */
function backgroundedCallOf(state: AcpSessionState, step: BackgroundedStep): string | undefined {
  const name = step.backgroundTaskId;
  const { live, steer } = state;
  if (live === undefined || name === undefined || awaitedCallOf(state, name) !== undefined) {
    return undefined;
  }
  const bound = live.drawer.callOfTask(name);
  const isSchedule = isScheduleDescription(firstLineOf(step.backgroundDescription ?? ""));
  if (bound === undefined && !isSchedule && !isEveryCallAnnounced(steer.background)) {
    return undefined;
  }
  return backgroundedToolOf(steer.openForegroundTools, step.backgroundDescription, bound);
}

/**
 * `agy`'s transcript says a command of the turn went to the background. Its call, when known and open, is answered
 * so; a call the witness names that is not announced yet waits for its announcement; any other task is counted.
 */
function observeToolBackgrounded(
  state: AcpSessionState,
  step: BackgroundedStep,
  chosen: string | undefined,
): void {
  const name = step.backgroundTaskId ?? "";
  const { steer, live } = state;
  const taskCall = live?.drawer.callOfTask(name) ?? chosen;
  const awaited = awaitedCallOf(state, name);
  if (taskCall !== undefined && steer.openForegroundTools.delete(taskCall)) {
    live?.drawer.onUpdate(toolResultUpdateOf(taskCall, step));
  } else if (awaited !== undefined) {
    steer.background.awaited.set(awaited, step);
  } else if (taskCall === undefined) {
    steer.background.untied.add(name);
  }
  showSteered(state);
  noteIfOnlyBackground(state);
}

/** `agy` announced a call. One the witness tied a task already in the background to is answered so at once. */
function observeCallAnnounced(state: AcpSessionState, toolCallId: string): void {
  const { background, openForegroundTools } = state.steer;
  background.announced.add(toolCallId);
  const step = background.awaited.get(toolCallId);
  if (step === undefined) {
    return;
  }
  background.awaited.delete(toolCallId);
  openForegroundTools.delete(toolCallId);
  state.live?.drawer.onUpdate(toolResultUpdateOf(toolCallId, step));
}

/** A step of the turn that stands: the calls it makes are calls the turn made. */
function observeStepCalls(
  state: AcpSessionState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  if (step.isDiscarded !== true) {
    state.steer.background.callsMade += step.toolCalls.length;
  }
}

/** `agy` reported a task's end: it holds no call of the turn open any more. */
function forgetEndedTask(state: AcpSessionState, taskName: string): void {
  const { background } = state.steer;
  background.untied.delete(taskName);
  for (const [callId, step] of background.awaited) {
    if (step.backgroundTaskId === taskName) {
      background.awaited.delete(callId);
    }
  }
}

export {
  backgroundedCallOf,
  forgetEndedTask,
  isTurnOnlyBackground,
  noteIfOnlyBackground,
  observeCallAnnounced,
  observeStepCalls,
  observeToolBackgrounded,
};
