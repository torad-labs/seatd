import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { backgroundTasksChangedFrame } from "./acp-control-frames.policy.ts";
import { finishedBlockFrames, streamEventFrame, thinkingTokensFrame } from "./acp-frames.policy.ts";
import type { RunningTask } from "./acp-interaction-work.types.ts";
import { createAppResults } from "./acp-mcp-app-results.service.ts";
import {
  assistantMessageOf,
  blockDeltaEvent,
  blockStartEvent,
  messageEndEvents,
  messageStartEvent,
  toolUseStartEvents,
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
  emitStream(state, messageStartEvent(state.messageId, state.currentModel));
}

/** A late compaction can copy the open message into the new history without re-emitting it to Desktop. */
function recordBlock(state: DrawerState, id: string, block: JsonRecord, stopReason: string | null): string {
  const uuid = state.deps.uuid();
  const message = assistantMessageOf({ id, model: state.currentModel, content: [block], stopReason });
  recordTranscript(state, { kind: "assistant", uuid, message }, "assistant");
  return uuid;
}

function finishBlock(state: DrawerState, index: number, block: JsonRecord, stopReason: string | null): void {
  const { messageId: id, writtenMessageId, currentModel: model } = state;
  if (id === undefined || writtenMessageId === undefined) {
    return;
  }
  state.messageBlocks.push(block);
  const uuid = recordBlock(state, writtenMessageId, block, stopReason);
  for (const frame of finishedBlockFrames(state.frameContext, block, { id, model, index, uuid })) {
    state.deps.writeLine(frame);
  }
}

function closeOpenBlock(state: DrawerState, stopReason: string | null): void {
  const { openBlock } = state;
  if (openBlock !== undefined) {
    state.openBlock = undefined;
    finishBlock(state, openBlock.index, writtenBlockOf(openBlock.kind, openBlock.text), stopReason);
  }
}

function closeMessage(state: DrawerState, stopReason: string): void {
  if (state.messageId === undefined) {
    return;
  }
  closeOpenBlock(state, stopReason);
  state.messageId = undefined;
  state.writtenMessageId = undefined;
  state.messageBlocks = [];
  for (const event of messageEndEvents(stopReason)) {
    emitStream(state, event);
  }
}

function appendChunk(state: DrawerState, kind: "text" | "thinking", chunk: string): void {
  if (chunk.length === 0) {
    return;
  }
  ensureMessage(state);
  if (state.openBlock !== undefined && state.openBlock.kind !== kind) {
    closeOpenBlock(state, null);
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
  closeOpenBlock(state, "tool_use");
  state.deps.onTurnOutput?.({ kind: "tool", call: toolCallId, tool, title, input });
  const index = state.blockIndex;
  state.blockIndex += 1;
  for (const event of toolUseStartEvents(index, { id: toolCallId, name: tool, input })) {
    emitStream(state, event);
  }
  finishBlock(state, index, { type: "tool_use", id: toolCallId, name: tool, input }, "tool_use");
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
    currentModel: deps.model ?? "",
    afterTurn: [],
    messageId: undefined,
    writtenMessageId: undefined,
    blockIndex: 0,
    openBlock: undefined,
    messageBlocks: [],
    lastThinkingBeatAt: 0,
  };
}

export {
  appendChunk,
  closeMessage,
  createDrawerState,
  emitBackgroundTasksSnapshot,
  emitToolUse,
  recordBlock,
};
