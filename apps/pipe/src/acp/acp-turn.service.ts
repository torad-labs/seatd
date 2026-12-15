import type { JsonRecord, JsonValue, ToolCard, TurnEnd } from "./acp.types.ts";
import type { Compaction } from "./acp-compaction.types.ts";
import { toolResultTextOf } from "./acp-control.policy.ts";
import { resultFrame, toolResultBlockOf, toolResultFrame } from "./acp-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { bindSubagentConversationId, hasBoundSubagentConversation } from "./acp-subagent-bindings.service.ts";
import { stopAwaitedSubagent } from "./acp-subagent-stop.service.ts";
import { conversationIdFromUpdate } from "./acp-subagent-transcript.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";
import { compactTranscript, endCompactingShown, showCompacting } from "./acp-turn-compaction.service.ts";
import type { DrawerState, TurnDrawerDeps } from "./acp-turn-drawer.types.ts";
import { registerTrackedTask } from "./acp-turn-external-tasks.service.ts";
import { type DrawerRecordMethods, recordMethodsOf } from "./acp-turn-records.service.ts";
import { type DrawerTaskMethods, subagentDiscoveryTimedOut, taskMethodsOf } from "./acp-turn-stop.service.ts";
import {
  appendChunk,
  closeMessage,
  createDrawerState,
  emitToolUse,
  recordTranscript,
} from "./acp-turn-stream.service.ts";
import {
  completeKilledSubagents,
  completeTrackedTask,
  emitTaskProgress,
  isTerminalToolStatus,
  startTrackedToolTask,
  stopSubagentWatcher,
  taskStatusOf,
} from "./acp-turn-tasks.service.ts";
import { backgroundTaskFromText } from "./acp-wakeup.policy.ts";

/* Coordinates turn drawing and task updates (`local_agent`, `local_bash`), in a turn and after its `result`. */

interface TurnDrawer extends DrawerTaskMethods, DrawerRecordMethods {
  readonly parentUuid: string | null;
  setParentUuid(uuid: string | null): void;
  setMcpServerNames(names: readonly string[]): void;
  /** The model a `set_model` switched to, for the rest of the turn too. */
  setModel(model: string): void;
  beginTurn(options: { readonly model: string; readonly isSilent: boolean }): void;
  /** `agy` compacts before it answers the turn begun: Desktop is told until `agy` draws, compacts or the turn ends. */
  showCompacting(): void;
  onUpdate(update: JsonRecord, source?: "acp"): void;
  onAcpUpdateOutsideTurn(update: JsonRecord): void;
  cardForCall(call: JsonRecord, source?: "acp"): ToolCard;
  presentToolCard(toolCallId: string, card: ToolCard): void;
  setToolResultOverride(toolCallId: string, text: string): void;
  completeSyntheticToolUse(toolCallId: string, text: string, options?: { isError: boolean }): void;
  flushOpenMessage(stopReason: string): void;
  /** `agy` compacted its context: the transcript ends there too, between two steps. */
  compact(compaction: Compaction): void;
  endTurn(end: TurnEnd): void;
  flushTranscript(): Promise<void>;
}

const UNFINISHED_CALL_TEXT = "The turn ended while agy was still running this call.";
/** What only a model call draws: `agy` is past compacting once one comes. A running call's update says nothing of it. */
const MODEL_DRAWN_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

function emitToolResultFrame(
  state: DrawerState,
  toolCallId: string,
  options: { readonly text: string; readonly isError: boolean },
): void {
  if (state.settledToolUses.has(toolCallId)) {
    return;
  }
  state.settledToolUses.add(toolCallId);
  closeMessage(state, "tool_use");
  const content: readonly JsonValue[] = [toolResultBlockOf(toolCallId, options)];
  const uuid = state.deps.uuid();
  state.deps.writeLine(toolResultFrame(state.deps.owner.sessionId, content, { uuid }));
  state.unansweredToolUses.delete(toolCallId);
  if (!state.compactedToolUses.delete(toolCallId)) {
    recordTranscript(state, { kind: "user", uuid, message: { role: "user", content } }, "tool result");
  }
}

function canTrackAsyncSubagent(state: DrawerState, toolCallId: string, text: string): boolean {
  const isErrorText = text.trim().length > 0 && conversationIdFromUpdate({ rawOutput: text }) === undefined;
  if (isErrorText && !state.authoritativeSubagentTasks.has(toolCallId)) {
    return false;
  }
  return hasBoundSubagentConversation(state, toolCallId) || state.subagentWatchers.has(toolCallId);
}

function keepLocalAgentAlive(
  state: DrawerState,
  toolCallId: string,
  options: { readonly status: string; readonly text: string; readonly isOutsideTurn: boolean },
): boolean {
  const tracked = state.trackedTasks.get(toolCallId);
  if (tracked?.taskType !== "local_agent" || options.status !== "completed") {
    return false;
  }
  if (
    options.isOutsideTurn &&
    state.settledToolUses.has(toolCallId) &&
    !state.answeredAtTurnEnd.has(toolCallId)
  ) {
    return true;
  }
  if (!canTrackAsyncSubagent(state, toolCallId, options.text)) {
    return false;
  }
  if (options.isOutsideTurn) {
    state.settledToolUses.add(toolCallId);
  } else {
    let spawnText = options.text;
    if (spawnText.length === 0) {
      spawnText = "Subagent running in background";
    }
    emitToolResultFrame(state, toolCallId, { text: spawnText, isError: false });
  }
  return true;
}

function registerBackgroundedCommand(state: DrawerState, text: string, toolCallId: string): void {
  const bgTask = backgroundTaskFromText(text);
  if (bgTask !== undefined) {
    registerTrackedTask(state, {
      taskId: bgTask.taskId,
      taskType: "local_bash",
      description: bgTask.description ?? "Background command",
      isBackgrounded: true,
      command: bgTask.description,
      originToolUseId: toolCallId,
    });
  }
}

function handleToolUpdate(state: DrawerState, update: JsonRecord, source?: "acp" | "outside"): void {
  const toolCallId = stringField(update, "toolCallId");
  if (toolCallId === undefined) {
    return;
  }
  const text = toolResultTextOf(update);
  const isOutsideTurn = source === "outside";
  if (source !== undefined && state.trackedTasks.get(toolCallId)?.isAcpSpawn === true) {
    const conversationId = conversationIdFromUpdate(update);
    if (conversationId !== undefined) {
      bindSubagentConversationId(state, toolCallId, conversationId);
    }
  }
  const status = stringField(update, "status");
  if (!isTerminalToolStatus(status)) {
    stopAwaitedSubagent(state, toolCallId);
    emitTaskProgress(state, toolCallId, update);
    return;
  }
  if (
    state.completedTools.has(toolCallId) ||
    keepLocalAgentAlive(state, toolCallId, { status, text, isOutsideTurn })
  ) {
    // Only a subagent still running is stopped: one this update ends has its waiting stops given up instead.
    stopAwaitedSubagent(state, toolCallId);
    return;
  }
  stopSubagentWatcher(state, toolCallId);
  const overrideText = state.toolResultOverrides.get(toolCallId);
  state.toolResultOverrides.delete(toolCallId);
  let resolvedText = text;
  if (resolvedText.trim().length === 0 && overrideText !== undefined) {
    resolvedText = overrideText;
  }
  if (!isOutsideTurn) {
    emitToolResultFrame(state, toolCallId, { text: resolvedText, isError: status !== "completed" });
    registerBackgroundedCommand(state, resolvedText, toolCallId);
  }
  completeKilledSubagents(state, toolCallId, status);
  const end = { status: taskStatusOf(status), summary: resolvedText, shouldRetire: false };
  if (!completeTrackedTask(state, toolCallId, end)) {
    state.completedTools.add(toolCallId);
  }
}

function emitToolCard(state: DrawerState, toolCallId: string, card: ToolCard): void {
  if (emitToolUse(state, toolCallId, card)) {
    startTrackedToolTask(state, toolCallId, card);
  }
}

function handleActiveUpdate(state: DrawerState, update: JsonRecord, source?: "acp"): void {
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
    const id = stringField(update, "toolCallId");
    emitToolCard(state, id ?? state.deps.uuid(), toolCardOf(update, state.mcpServerNames, source));
  } else if (kind === "tool_call_update") {
    handleToolUpdate(state, update, source);
  }
}

/**
 * A turn that ends while `agy` still runs a call (a new message or an interrupt closes its own turn) answers the call
 * first, so a transcript never holds a call without its result; the real result, if it comes, is not drawn again.
 */
function finishTurn(state: DrawerState, end: TurnEnd): void {
  const { isSilent } = state;
  state.isTurnActive = false;
  state.isSilent = false;
  if (isSilent) {
    state.unansweredToolUses.clear();
    return;
  }
  for (const toolCallId of [...state.unansweredToolUses]) {
    state.answeredAtTurnEnd.add(toolCallId);
    emitToolResultFrame(state, toolCallId, { text: UNFINISHED_CALL_TEXT, isError: false });
    if (end.stopReason === "cancelled" && state.trackedTasks.get(toolCallId)?.taskType === "local_bash") {
      completeTrackedTask(state, toolCallId, { status: "stopped", summary: UNFINISHED_CALL_TEXT });
    }
  }
  let reason = "end_turn";
  if (typeof end.stopReason === "string" && end.stopReason.length > 0) {
    reason = end.stopReason;
  }
  closeMessage(state, reason);
  endCompactingShown(state, "over");
  state.deps.writeLine(resultFrame(state.frameContext, end));
}

function presentToolCardInTurn(state: DrawerState, toolCallId: string | undefined, card: ToolCard): void {
  if (toolCallId !== undefined && state.isTurnActive && !state.isSilent) {
    endCompactingShown(state, "over");
    emitToolCard(state, toolCallId, card);
  }
}

function createTurnDrawer(deps: TurnDrawerDeps): TurnDrawer {
  const state: DrawerState = createDrawerState(deps, (taskId: string): void =>
    subagentDiscoveryTimedOut(state, taskId),
  );
  return {
    get parentUuid(): string | null {
      return state.parentUuid;
    },
    setParentUuid: (uuid: string | null): void => {
      state.parentUuid = uuid;
    },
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
    onUpdate: (update: JsonRecord, source?: "acp"): void => handleActiveUpdate(state, update, source),
    onAcpUpdateOutsideTurn: (update: JsonRecord): void => {
      if (stringField(update, "sessionUpdate") === "tool_call_update") {
        handleToolUpdate(state, update, "outside");
      }
    },
    cardForCall: (call: JsonRecord, source?: "acp"): ToolCard =>
      toolCardOf(call, state.mcpServerNames, source),
    presentToolCard: (toolCallId: string, card: ToolCard): void =>
      presentToolCardInTurn(state, toolCallId, card),
    setToolResultOverride: (toolCallId: string, text: string): void => {
      state.toolResultOverrides.set(toolCallId, text);
    },
    completeSyntheticToolUse: (id: string, text: string, options?: { isError: boolean }): void => {
      if (state.isTurnActive && !state.isSilent) {
        emitToolResultFrame(state, id, { text, isError: options?.isError === true });
      }
    },
    ...taskMethodsOf(state),
    flushOpenMessage: (stopReason: string): void => {
      if (state.isTurnActive && !state.isSilent) {
        closeMessage(state, stopReason);
      }
    },
    compact: (compaction: Compaction): void => compactTranscript(state, compaction),
    endTurn: (end: TurnEnd): void => finishTurn(state, end),
    flushTranscript: (): Promise<void> => state.transcriptChain,
  };
}

export type { TurnDrawer };
export { createTurnDrawer };
