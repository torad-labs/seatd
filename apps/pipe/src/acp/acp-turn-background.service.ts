import type { WakeupTranscriptStep } from "./acp.types.ts";
import { backgroundedToolOf, firstLineOf, isScheduleDescription } from "./acp-open-tools.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { showSteered } from "./acp-turn-prompt.service.ts";
import type { BackgroundedStep, BackgroundTies } from "./acp-turn-steer.types.ts";
import { toolResultUpdateOf } from "./acp-wakeup.policy.ts";

/*
 * Which call of a person's turn a command `agy` sent to the background is, so that its card is answered as such and
 * its task's row is named by the call and stopped through it. The turn's end does not depend on any of this: `agy`
 * ends it with its reply (`acp-turn-end.service.ts`).
 *
 * `agy`'s transcript names the task, never the call, and can say a command went to the background before the ACP
 * `tool_call` announces it, while another command of its step is the one open. So a result settles a call only when
 * its task is known to be of it: the call the launch witness names, settled as that call is announced, or the one
 * command open once every call the transcript says the turn made is announced. Any other task is tied to no call.
 */

function createBackgroundTies(): BackgroundTies {
  return { awaited: new Map(), announced: new Set(), callsMade: 0 };
}

function clearBackgroundTies(ties: BackgroundTies): void {
  ties.awaited.clear();
  ties.announced.clear();
  ties.callsMade = 0;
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
  const isEveryCallAnnounced = steer.background.announced.size >= steer.background.callsMade;
  if (bound === undefined && !isSchedule && !isEveryCallAnnounced) {
    return undefined;
  }
  return backgroundedToolOf(steer.openForegroundTools, step.backgroundDescription, bound);
}

/**
 * `agy`'s transcript says a command of the turn went to the background. Its call, when known and open, is answered
 * so; a call the witness names that is not announced yet is answered so as it is announced.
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
  }
  showSteered(state);
  state.wakeup?.onTurnReadyToEnd();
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

export {
  backgroundedCallOf,
  clearBackgroundTies,
  createBackgroundTies,
  observeCallAnnounced,
  observeStepCalls,
  observeToolBackgrounded,
};
