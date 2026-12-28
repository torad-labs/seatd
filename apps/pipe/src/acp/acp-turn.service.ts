import type { JsonRecord, ToolCard, TurnEnd } from "./acp.types.ts";
import type { Compaction } from "./acp-compaction.types.ts";
import { toolResultTextOf } from "./acp-control.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { bindSubagentConversationId } from "./acp-subagent-bindings.service.ts";
import { stopAwaitedSubagent } from "./acp-subagent-stop.service.ts";
import { conversationIdFromUpdate } from "./acp-subagent-transcript.policy.ts";
import { bindLaunch, openInvocation } from "./acp-task-launch.service.ts";
import {
  callOfTask,
  faceOf,
  isFailureWithheld,
  lifecycleOfName,
  lifecycleOfRow,
  noteCallOver,
  noteCallStatus,
  noteLeaveAsked,
  noteReleased,
} from "./acp-task-lifecycle.service.ts";
import type { ScheduleKind, TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import { routeOfUpdate } from "./acp-task-link.service.ts";
import {
  type BackgroundingAnswer,
  type BackgroundingRequest,
  backgroundingOf,
  isResultOfAnotherCall,
  showTaskOfResult,
} from "./acp-task-release.service.ts";
import { sharedTaskMethodsOf } from "./acp-task-shared.service.ts";
import { endCallLate, endUnconfirmedCommand } from "./acp-task-unconfirmed.service.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";
import { compactTranscript, endCompactingShown, showCompacting } from "./acp-turn-compaction.service.ts";
import type { DrawerState, TurnDrawerDeps } from "./acp-turn-drawer.types.ts";
import { type DrawerLeaveMethods, endRefusedCall, leaveMethodsOf } from "./acp-turn-leave.service.ts";
import { breakOff, endOpenWork } from "./acp-turn-open-work.service.ts";
import { type DrawerRecordMethods, recordMethodsOf } from "./acp-turn-records.service.ts";
import { tellResult } from "./acp-turn-result.service.ts";
import { emitToolResultFrame, flushOpenMessage, keepLocalAgentAlive } from "./acp-turn-results.service.ts";
import { type DrawerTaskMethods, subagentDiscoveryTimedOut, taskMethodsOf } from "./acp-turn-stop.service.ts";
import { appendChunk, createDrawerState, emitToolUse } from "./acp-turn-stream.service.ts";
import {
  completeKilledSubagents,
  completeTrackedTask,
  emitTaskProgress,
  isTerminalToolStatus,
  startTrackedToolTask,
  stopSubagentWatcher,
  taskStatusOf,
} from "./acp-turn-tasks.service.ts";
import { queuePlaceSave } from "./acp-turn-transcript.service.ts";

/* Coordinates turn drawing and task updates (`local_agent`, `local_bash`), in a turn and after its `result`. */

interface TurnDrawer extends DrawerTaskMethods, DrawerRecordMethods, DrawerLeaveMethods {
  readonly apps: DrawerState["apps"];
  setParentUuid(uuid: string | null): void;
  /**
   * Has `save` given the last row the transcript holds, once every row queued so far is written. The place is told
   * nowhere else: a delivery cursor read as a turn ends would stop short of the rows on their way (`queuePlaceSave`).
   */
  savePlace(save: (place: string | null) => Promise<void> | undefined): void;
  setMcpServerNames(names: readonly string[]): void;
  /** The model a `set_model` switched to, for the rest of the turn too. */
  setModel(model: string): void;
  beginTurn(options: { readonly model: string; readonly isSilent: boolean }): void;
  /** `agy` compacts before it answers the turn begun: Desktop is told until `agy` draws, compacts or the turn ends. */
  showCompacting(): void;
  onUpdate(update: JsonRecord, source?: "driver"): void;
  onUpdateOutsideTurn(update: JsonRecord): void;
  cardForCall(call: JsonRecord, source?: "driver"): ToolCard;
  /**
   * Draws the card of the call `agy` knows by `toolCallId`, in a turn that is shown, and answers the id Desktop knows
   * that card by. It is the call id itself for a call id's first use, and an id of its own for a later one
   * (`faceIdOf`): whatever is then asked of Desktop about the call names the card by this id, never by `agy`'s.
   */
  presentToolCard(toolCallId: string, card: ToolCard): string;
  /**
   * The same, for a call `agy` asks Desktop's leave to run. Until `agy` is told it may (`noteLeaveGiven`) or says the
   * call is running, the call was never run: its turn's end ends its row, where it keeps the row of one that may run.
   */
  presentCallAwaitingLeave(toolCallId: string, card: ToolCard): string;
  completeSyntheticToolUse(toolCallId: string, text: string, options?: { isError: boolean }): void;
  flushOpenMessage(stopReason: "pause_turn" | "tool_use"): void;
  /** `agy` compacted its context: the transcript ends there too, between two steps. */
  compact(compaction: Compaction): void;
  endTurn(end: TurnEnd): void;
  /** The turn's message is given again: what `agy` left open of the turn is closed for Desktop, with no result. */
  breakOff(how: { readonly isLost: boolean }): void;
  flushTranscript(): Promise<void>;
  /** Whether the named work, or all of it when none is named, holds no turn; nothing is moved by asking. */
  backgroundingOf(request: BackgroundingRequest): BackgroundingAnswer;
  /** The call a task name is of, when that is known exactly; nothing when it is not. */
  callOfTask(taskName: string): string | undefined;
  /** Whether more than one launch of this connection claims the task name, so that it names no one call. */
  isTaskContested(taskName: string): boolean;
  /** For a schedule's task or call, whether its `schedule` call's own arguments made it a timer or a cron. */
  scheduleKindOf(name: string): ScheduleKind | undefined;
  /** The invocation a Desktop row is of: its call's row and its task's row are of the same one. */
  lifecycleOfRow(rowId: string): TaskLifecycle | undefined;
  /**
   * A stop found the command's launch gone and signalled nothing: ends the row of a command not seen to end since
   * its turn ended from under it, and says whether it did. Any other row is left to what `agy` reports of it.
   */
  endUnconfirmedTask(taskId: string): boolean;
}

/** What only a model call draws: `agy` is past compacting once one comes. A running call's update says nothing of it. */
const MODEL_DRAWN_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

/**
 * Tells the result of a call `agy` ended and ends the call's row. A call that completed is answered first. One that
 * failed or was cancelled has its row end before its result: Desktop holds a failed or stopped end on a call with no
 * result yet and drops it when the result is an error, where an end that comes after the result is drawn as a
 * background command of its own beside the call. A failure that is not yet the row's end (`isFailureWithheld`)
 * leaves the row, so that call is answered first too.
 */
function endCall(
  state: DrawerState,
  toolCallId: string,
  call: { readonly status: string; readonly text: string; readonly isOutsideTurn: boolean },
): void {
  const { status, text } = call;
  const outcome = taskStatusOf(status);
  const isRowFirst = outcome === "stopped" || (outcome === "failed" && !isFailureWithheld(state, toolCallId));
  const tellResult = (): void => {
    if (!call.isOutsideTurn) {
      emitToolResultFrame(state, toolCallId, { text, isError: status !== "completed" });
    }
  };
  if (!isRowFirst) {
    tellResult();
  }
  // A turn's synthetic tool result settles the transcript, not the command. Register its replacement before
  // retiring the call, even if the answer arrived between prompts.
  if (status === "completed") {
    showTaskOfResult(state, { toolCallId, text });
  }
  completeKilledSubagents(state, toolCallId, status);
  if (!completeTrackedTask(state, toolCallId, { status: outcome, summary: text, shouldRetire: false })) {
    state.completedTools.add(toolCallId);
    noteCallOver(state, toolCallId);
  }
  if (isRowFirst) {
    tellResult();
  }
}

function handleToolUpdate(state: DrawerState, update: JsonRecord, source?: "driver" | "outside"): void {
  const text = toolResultTextOf(update);
  const status = stringField(update, "status");
  const isTerminal = isTerminalToolStatus(status);
  const route = routeOfUpdate(state, stringField(update, "toolCallId"), { text, status, isTerminal });
  if (route === undefined) {
    return;
  }
  const { callId, toolCallId } = route;
  const isOutsideTurn = source === "outside";
  if (source !== undefined && state.trackedTasks.get(toolCallId)?.isNamedSpawn === true) {
    const conversationId = conversationIdFromUpdate(update);
    if (conversationId !== undefined) {
      bindSubagentConversationId(state, toolCallId, conversationId);
    }
  }
  noteCallStatus(state, toolCallId, status);
  // `agy` asks its hook after it announces the call: the launch is bound once the witness has recorded it, at each
  // word of the call and at its last, so that a launch witnessed under the call's id is its before the id is used
  // again.
  bindLaunch(state, state.lifecycle.byFace.get(toolCallId));
  if (!isTerminal) {
    stopAwaitedSubagent(state, toolCallId);
    emitTaskProgress(state, toolCallId, update);
    return;
  }
  if (state.completedTools.has(toolCallId)) {
    stopAwaitedSubagent(state, toolCallId);
    endCallLate(state, { toolCallId, status, text });
    return;
  }
  // Only `agy` says which call a result is of; one drawn from its transcript for a call it is not of draws nothing.
  if (source === undefined && isResultOfAnotherCall(state, { toolCallId: faceOf(state, callId), text })) {
    return;
  }
  if (endRefusedCall(state, toolCallId, text)) {
    return;
  }
  if (keepLocalAgentAlive(state, toolCallId, { status, text, isOutsideTurn })) {
    // Only a subagent still running is stopped: one this update ends has its waiting stops given up instead.
    stopAwaitedSubagent(state, toolCallId);
    noteReleased(state, toolCallId);
    return;
  }
  stopSubagentWatcher(state, toolCallId);
  endCall(state, toolCallId, { status, text, isOutsideTurn });
}

function emitToolCard(state: DrawerState, toolCallId: string, card: ToolCard): void {
  if (emitToolUse(state, toolCallId, card)) {
    startTrackedToolTask(state, toolCallId, card);
  }
}

function handleActiveUpdate(state: DrawerState, update: JsonRecord, source?: "driver"): void {
  if (!state.isTurnActive || state.isSilent) {
    return;
  }
  const kind = stringField(update, "sessionUpdate");
  if (kind !== undefined && MODEL_DRAWN_UPDATES.has(kind)) {
    endCompactingShown(state, "over");
  }
  if (kind === "agent_message_chunk") {
    appendChunk(state, "text", stringField(recordField(update, "content"), "text") ?? "");
  } else if (kind === "agent_thought_chunk") {
    appendChunk(state, "thinking", stringField(recordField(update, "content"), "text") ?? "");
  } else if (kind === "tool_call") {
    const callId = stringField(update, "toolCallId") ?? state.deps.uuid();
    const card = toolCardOf(update, state.mcpServerNames, source);
    const faceId = openInvocation(state, { callId, update, card });
    emitToolCard(state, faceId, card);
    noteCallStatus(state, faceId, stringField(update, "status"));
  } else if (kind === "tool_call_update") {
    handleToolUpdate(state, update, source);
  }
}

function finishTurn(state: DrawerState, end: TurnEnd): void {
  const { isSilent } = state;
  const isToolCut = state.unansweredToolUses.size > 0;
  state.apps.clear();
  state.isTurnActive = false;
  state.isSilent = false;
  if (isSilent) {
    state.unansweredToolUses.clear();
    return;
  }
  endOpenWork(state, end, end.stopReason ?? "end_turn");
  tellResult(state, { ...end, isToolCut });
}

function presentToolCardInTurn(state: DrawerState, toolCallId: string, card: ToolCard): string {
  if (!state.isTurnActive || state.isSilent) {
    // Nothing is drawn: the call is known to Desktop, if at all, by the card its newest invocation already has.
    return faceOf(state, toolCallId);
  }
  endCompactingShown(state, "over");
  const faceId = openInvocation(state, { callId: toolCallId, card });
  emitToolCard(state, faceId, card);
  return faceId;
}

/** Draws the card of a call `agy` asks Desktop's leave to run, and notes that the call waits on it. */
function presentForLeave(state: DrawerState, toolCallId: string, card: ToolCard): string {
  const faceId = presentToolCardInTurn(state, toolCallId, card);
  noteLeaveAsked(state, faceId);
  return faceId;
}

function createTurnDrawer(deps: TurnDrawerDeps): TurnDrawer {
  const state: DrawerState = createDrawerState(deps, (taskId: string): void =>
    subagentDiscoveryTimedOut(state, taskId),
  );
  return {
    apps: state.apps,
    setParentUuid: (uuid: string | null): void => {
      state.parentUuid = uuid;
    },
    savePlace: (save: (place: string | null) => Promise<void> | undefined): void =>
      queuePlaceSave(state, save),
    setMcpServerNames: (names: readonly string[]): void => {
      state.mcpServerNames = names;
    },
    setModel: (model: string): void => {
      state.currentModel = model;
    },
    ...recordMethodsOf(state),
    beginTurn: (options: { readonly model: string; readonly isSilent: boolean }): void => {
      state.currentModel = options.model;
      state.isSilent = options.isSilent;
      state.isTurnActive = true;
    },
    showCompacting: (): void => {
      if (state.isTurnActive && !state.isSilent) {
        showCompacting(state);
      }
    },
    onUpdate: (update: JsonRecord, source?: "driver"): void => handleActiveUpdate(state, update, source),
    onUpdateOutsideTurn: (update: JsonRecord): void => {
      if (stringField(update, "sessionUpdate") === "tool_call_update") {
        handleToolUpdate(state, update, "outside");
      }
    },
    cardForCall: (call: JsonRecord, source?: "driver"): ToolCard =>
      toolCardOf(call, state.mcpServerNames, source),
    presentToolCard: (toolCallId: string, card: ToolCard): string =>
      presentToolCardInTurn(state, toolCallId, card),
    presentCallAwaitingLeave: (id: string, card: ToolCard): string => presentForLeave(state, id, card),
    ...leaveMethodsOf(state),
    completeSyntheticToolUse: (id: string, text: string, options?: { isError: boolean }): void => {
      if (state.isTurnActive && !state.isSilent) {
        emitToolResultFrame(state, faceOf(state, id), { text, isError: options?.isError === true });
      }
    },
    ...taskMethodsOf(state),
    ...sharedTaskMethodsOf(state),
    backgroundingOf: (request: BackgroundingRequest): BackgroundingAnswer => backgroundingOf(state, request),
    callOfTask: (taskName: string): string | undefined => callOfTask(state, taskName),
    isTaskContested: (taskName: string): boolean =>
      state.deps.launchBindings?.callOf(taskName) === "ambiguous",
    scheduleKindOf: (name: string): ScheduleKind | undefined => lifecycleOfName(state, name)?.scheduleKind,
    lifecycleOfRow: (rowId: string): TaskLifecycle | undefined => lifecycleOfRow(state, rowId),
    endUnconfirmedTask: (taskId: string): boolean => endUnconfirmedCommand(state, taskId, "stop"),
    // A message is open only in a turn that is active and drawn: nothing opens one otherwise.
    flushOpenMessage: (stopReason: "pause_turn" | "tool_use"): void => flushOpenMessage(state, stopReason),
    compact: (compaction: Compaction): void => compactTranscript(state, compaction),
    endTurn: (end: TurnEnd): void => finishTurn(state, end),
    breakOff: (how: { readonly isLost: boolean }): void => breakOff(state, how),
    flushTranscript: (): Promise<void> => state.transcriptChain,
  };
}

export type { TurnDrawer };
export { createTurnDrawer };
