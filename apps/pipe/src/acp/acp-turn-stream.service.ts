import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { backgroundTasksChangedFrame } from "./acp-control-frames.policy.ts";
import { assistantFrame, streamEventFrame, thinkingTokensFrame } from "./acp-frames.policy.ts";
import type { RunningTask } from "./acp-interaction-work.types.ts";
import { createAppResults } from "./acp-mcp-app-results.service.ts";
import {
  assistantMessageOf,
  blockDeltaEvent,
  blockStartEvent,
  blockStopEvent,
  messageEndEvents,
  messageStartEvent,
  toolUseEvents,
  writtenBlockOf,
} from "./acp-message-events.policy.ts";
import type { ActiveTaskSummary } from "./acp-task.types.ts";
import { createLifecycleLedger } from "./acp-task-lifecycle.service.ts";
import type { DrawerState, TurnDrawerDeps } from "./acp-turn-drawer.types.ts";
import { recordTranscript } from "./acp-turn-transcript.service.ts";

/*
 * Streaming message and content-block emission for `acp-turn.service.ts`: opens/closes Claude `message_start`,
 * `content_block_*`, `assistant`, `task_started`, `background_tasks_changed`, `thinking_tokens`, and live
 * subagent progress frames.
 */

const THINKING_HEARTBEAT_MS = 1000;

/**
 * Lists the rows still running. The rows of commands that outlived an earlier connection are listed with this
 * connection's own (`acp-carried-launches.service.ts`): a list without them would tell Desktop they had ended.
 */
function emitBackgroundTasksSnapshot(state: DrawerState, shouldDraw = true): void {
  const tasks: ActiveTaskSummary[] = [...(state.deps.carriedRows?.() ?? [])];
  const running: RunningTask[] = tasks.map(({ taskId, taskType, description }) => ({
    task: taskId,
    work: taskType,
    title: description,
  }));
  for (const task of state.trackedTasks.values()) {
    const { rowId, taskType, description } = task;
    const tracked = { task: rowId, work: taskType, title: description };
    if (taskType === "local_agent" || task.isBackgrounded) {
      tasks.push({ taskId: rowId, taskType, description });
      running.push(tracked);
    } else {
      // The drawer can stop a foreground command too. A displayed row alone cannot grant that authority.
      running.push({ ...tracked, isForeground: true });
    }
  }
  state.deps.onTurnOutput?.({ kind: "tasks", running });
  if (shouldDraw) {
    state.deps.writeLine(backgroundTasksChangedFrame(state.frameContext, tasks));
  }
}

function emitStream(state: DrawerState, event: JsonRecord): void {
  state.deps.writeLine(streamEventFrame(state.frameContext, event));
}

function ensureMessage(state: DrawerState): void {
  if (state.messageId !== undefined) {
    return;
  }
  state.messageId = `msg_${state.deps.uuid()}`;
  state.writtenMessageId = state.messageId;
  state.messageOpenedAt = state.deps.now();
  state.blockIndex = 0;
  state.messageBlocks = [];
  state.writtenBlocks = 0;
  state.messageLineUuid = undefined;
  emitStream(state, messageStartEvent(state.messageId, state.currentModel));
}

function closeOpenBlock(state: DrawerState): void {
  if (state.openBlock === undefined) {
    return;
  }
  emitStream(state, blockStopEvent(state.openBlock.index));
  state.messageBlocks.push(writtenBlockOf(state.openBlock.kind, state.openBlock.text));
  state.openBlock = undefined;
}

/**
 * Writes the open message's finished blocks to the transcript, a line for each under one message id, as Claude Code
 * does. A block is written when it is finished and not when the message is: a message with a tool call ends only with
 * the call's result, and whoever follows the transcript would see neither the call nor the words before it while the
 * tool runs. `stopReason` is null while it isn't known yet why the message will stop.
 */
function writeFinishedBlocks(state: DrawerState, stopReason: string | null): void {
  const { writtenMessageId: id, currentModel: model } = state;
  if (id === undefined) {
    return;
  }
  for (const block of state.messageBlocks.slice(state.writtenBlocks)) {
    const uuid = state.deps.uuid();
    const message = assistantMessageOf({ id, model, content: [block], stopReason });
    recordTranscript(state, { kind: "assistant", uuid, message }, "assistant");
    state.messageLineUuid = uuid;
  }
  state.writtenBlocks = state.messageBlocks.length;
}

function closeMessage(state: DrawerState, stopReason: string): void {
  if (state.messageId === undefined) {
    return;
  }
  closeOpenBlock(state);
  writeFinishedBlocks(state, stopReason);
  const id = state.messageId;
  const blocks = state.messageBlocks;
  // The message Desktop is given goes by its last line in the transcript.
  const uuid = state.messageLineUuid ?? state.deps.uuid();
  state.messageId = undefined;
  state.writtenMessageId = undefined;
  state.messageBlocks = [];
  for (const event of messageEndEvents(stopReason)) {
    emitStream(state, event);
  }
  const message = assistantMessageOf({ id, model: state.currentModel, content: blocks, stopReason });
  state.deps.writeLine(assistantFrame(state.deps.owner.sessionId, message, { uuid }));
}

function appendChunk(state: DrawerState, kind: "text" | "thinking", chunk: string): void {
  if (chunk.length === 0) {
    return;
  }
  ensureMessage(state);
  if (state.openBlock !== undefined && state.openBlock.kind !== kind) {
    closeOpenBlock(state);
    writeFinishedBlocks(state, null);
  }
  if (state.openBlock === undefined) {
    const index = state.blockIndex;
    state.blockIndex += 1;
    state.openBlock = { kind, index, text: "" };
    emitStream(state, blockStartEvent(index, writtenBlockOf(kind, "")));
  }
  state.openBlock.text += chunk;
  state.deps.onTurnOutput?.({ kind, text: chunk });
  emitStream(state, blockDeltaEvent(state.openBlock.index, kind, chunk));
  if (kind === "thinking" && state.deps.now() - state.lastThinkingBeatAt >= THINKING_HEARTBEAT_MS) {
    state.lastThinkingBeatAt = state.deps.now();
    state.deps.writeLine(thinkingTokensFrame(state.frameContext));
  }
}

function emitToolUse(state: DrawerState, toolCallId: string, card: ToolCard): boolean {
  if (state.seenTools.has(toolCallId)) {
    return false;
  }
  state.seenTools.add(toolCallId);
  state.apps.open(toolCallId, card);
  state.unansweredToolUses.add(toolCallId);
  const { name: tool, title, input } = card;
  ensureMessage(state);
  state.deps.onTurnOutput?.({ kind: "tool", call: toolCallId, tool, title, input });
  closeOpenBlock(state);
  const index = state.blockIndex;
  state.blockIndex += 1;
  for (const event of toolUseEvents(index, { id: toolCallId, name: tool, input })) {
    emitStream(state, event);
  }
  state.messageBlocks.push({ type: "tool_use", id: toolCallId, name: tool, input });
  writeFinishedBlocks(state, "tool_use");
  return true;
}

function createDrawerState(
  deps: TurnDrawerDeps,
  onSubagentDiscoveryTimeout: (taskId: string) => void,
): DrawerState {
  return {
    deps,
    frameContext: { sessionId: deps.owner.sessionId, uuid: () => deps.uuid() },
    apps: createAppResults(deps.witnessMcp),
    trackedTasks: new Map(),
    lifecycle: createLifecycleLedger(deps.generation),
    subagentWatchers: new Map(),
    subagentTaskByConversationId: new Map(),
    authoritativeSubagentTasks: new Set(),
    unfoundSubagents: new Set(),
    pendingSubagentStops: new Map(),
    pendingSubagentKills: new Map(),
    settledToolUses: new Set(),
    completedTools: new Set(),
    seenTools: new Set(),
    unansweredToolUses: new Set(),
    compactedToolUses: new Set(),
    answeredAtTurnEnd: new Set(),
    messageOpenedAt: 0,
    mcpServerNames: [],
    onSubagentDiscoveryTimeout,
    parentUuid: null,
    transcriptChain: Promise.resolve(),
    isSilent: false,
    isTurnActive: false,
    isCompactingShown: false,
    currentModel: "",
    messageId: undefined,
    writtenMessageId: undefined,
    blockIndex: 0,
    openBlock: undefined,
    messageBlocks: [],
    writtenBlocks: 0,
    messageLineUuid: undefined,
    lastThinkingBeatAt: 0,
  };
}

export {
  appendChunk,
  closeMessage,
  createDrawerState,
  emitBackgroundTasksSnapshot,
  emitToolUse,
  writeFinishedBlocks,
};
