import { taskProgressFrame } from "./acp-control-frames.policy.ts";
import {
  callOfTask,
  faceOf,
  lifecycleOfName,
  logLifecycle,
  noteTurnEnded,
} from "./acp-task-lifecycle.service.ts";
import type { TurnEnding } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { registerTrackedTask } from "./acp-turn-external-tasks.service.ts";
import { emitBackgroundTasksSnapshot } from "./acp-turn-stream.service.ts";
import { backgroundTaskFromText } from "./acp-wakeup.policy.ts";

/*
 * What holds a turn and what does not, for the turn drawer's tracked tasks: Desktop's request to move running work to
 * the background, and a command whose turn ended from under it. `agy` alone releases a call it holds in the
 * foreground, and only an outcome `agy` reports or an exit that was seen ends a command, so both are answered by what
 * is so and neither is taken on a request's word.
 */

/** What Desktop is answered when it asks for running work to be moved to the background. */
interface BackgroundingAnswer {
  /** True only when `agy` itself has let the work go: it holds no turn. */
  readonly isReleased: boolean;
  /** Why nothing was moved, when nothing was. */
  readonly reason: string;
  /** False when the drawer has no row the request means: the work may still be a carried command's. */
  readonly hasTask: boolean;
}

const NOT_RELEASABLE =
  "agy offers no way to move a running call to the background; a task is in the background only once agy leaves " +
  "it running";

const NO_TASK = "no such task is running";

/** True when the row's work holds no turn: `agy` left it running, or its turn ended from under it. */
function isRowReleased(state: DrawerState, name: string): boolean {
  const phase = lifecycleOfName(state, name)?.phase;
  return phase === "released" || phase === "unconfirmed";
}

/** Desktop's request: the row it names by its tool use, or none for every row. */
interface BackgroundingRequest {
  readonly requestId?: string | undefined;
  readonly toolUseId: string | undefined;
}

/**
 * Answers Desktop's `background_tasks` by what is so, and changes nothing: no driver request releases a call `agy`
 * holds in the foreground, so a row is said to be in the background only when `agy` released its work. With no row
 * named, that is asked of every row.
 */
function backgroundingOf(state: DrawerState, request: BackgroundingRequest): BackgroundingAnswer {
  const { toolUseId } = request;
  let names = [...state.trackedTasks.keys()];
  if (toolUseId !== undefined) {
    names = names.filter((name) => name === toolUseId);
  }
  let answer: BackgroundingAnswer = { isReleased: true, reason: "", hasTask: true };
  if (names.length === 0) {
    answer = { isReleased: false, reason: NO_TASK, hasTask: false };
  } else if (!names.every((name) => isRowReleased(state, name))) {
    answer = { isReleased: false, reason: NOT_RELEASABLE, hasTask: true };
  }
  let outcome = "backgrounding_refused_not_released";
  if (answer.isReleased) {
    outcome = "backgrounding_confirmed";
  } else if (names.length === 0) {
    outcome = "backgrounding_refused_no_task";
  }
  logLifecycle(state, {
    requestId: request.requestId,
    record: lifecycleOfName(state, toolUseId ?? ""),
    outcome,
  });
  return answer;
}

const INTERRUPTED_TEXT =
  "The turn was interrupted while this command ran. It was not seen to end, so it stays listed until its end is reported.";
const TURN_END_TEXT =
  "The turn ended without a result for this command. It was not seen to end, so it stays listed.";

/** What a command's row is told when its turn ends from under it, by how the turn ended. */
function unfinishedText(how: TurnEnding): typeof INTERRUPTED_TEXT | typeof TURN_END_TEXT {
  if (how === "interrupted") {
    return INTERRUPTED_TEXT;
  }
  return TURN_END_TEXT;
}

/**
 * A command, or a workflow run, whose turn ended while its call was open: at an interrupt, which is a request to `agy`, or by `agy`'s own
 * word that the turn is over. No exit of the command has been seen either way, so its row is told no end: it holds no
 * turn now, and is listed as running until `agy` reports its outcome or a stop of it is seen to take effect. Desktop
 * takes its list of running rows whole from here, so a command left off it would be shown as gone while it may run.
 */
function keepUnfinishedCommand(state: DrawerState, toolCallId: string, how: TurnEnding): void {
  const tracked = state.trackedTasks.get(toolCallId);
  if (tracked === undefined || tracked.taskType === "local_agent" || !noteTurnEnded(state, toolCallId, how)) {
    return;
  }
  state.trackedTasks.set(toolCallId, { ...tracked, isBackgrounded: true });
  state.deps.writeLine(
    taskProgressFrame(state.frameContext, {
      taskId: tracked.rowId,
      toolUseId: toolCallId,
      taskType: tracked.taskType,
      description: tracked.description,
      isBackgrounded: true,
      summary: unfinishedText(how),
    }),
  );
  emitBackgroundTasksSnapshot(state);
}

/**
 * Shows the task a call's own result says `agy` left running of it. The words are `agy`'s answer to a backgrounded
 * command, and any output can hold them, so the task is shown only when its name may be that call's
 * (`acp-task-lifecycle.policy.ts`): the call is a command, and nothing ties the name to another call.
 */
function showTaskOfResult(
  state: DrawerState,
  result: { readonly toolCallId: string; readonly text: string },
): void {
  const task = backgroundTaskFromText(result.text);
  if (task !== undefined) {
    registerTrackedTask(state, {
      taskId: task.taskId,
      taskType: "local_bash",
      description: task.description ?? "Background command",
      isBackgrounded: true,
      command: task.description,
      originToolUseId: result.toolCallId,
      isOwnResult: true,
    });
  }
}

/**
 * True when a result drawn from `agy`'s transcript for this call names a task that is known to be another call's.
 * The transcript gives a result no call id, so the call it was drawn for was chosen for it; where the task's own call
 * is known, a result chosen for any other call is not that call's, and nothing of it is drawn.
 */
function isResultOfAnotherCall(
  state: DrawerState,
  result: { readonly toolCallId: string; readonly text: string },
): boolean {
  const task = backgroundTaskFromText(result.text);
  if (task === undefined) {
    return false;
  }
  const callId = callOfTask(state, task.taskId);
  if (callId === undefined || faceOf(state, callId) === result.toolCallId) {
    return false;
  }
  logLifecycle(state, {
    record: lifecycleOfName(state, result.toolCallId),
    outcome: "result_refused_task_of_another_call",
  });
  return true;
}

export type { BackgroundingAnswer, BackgroundingRequest };
export { backgroundingOf, isResultOfAnotherCall, keepUnfinishedCommand, showTaskOfResult };
