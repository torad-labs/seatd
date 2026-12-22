import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { backgroundTasksChangedFrame } from "./acp-control-frames.policy.ts";
import { assistantFrame, streamEventFrame, thinkingTokensFrame } from "./acp-frames.policy.ts";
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
 *
 * Desktop is sent a message's `assistant` frame once, whole, as the message closes. The transcript gets each block as
 * it is finished, on a line of its own under the message's id, as Claude Code writes one: whoever follows a session by
 * its transcript then sees a call while it runs, and what was said before it, not both with the call's result.
 */

const THINKING_HEARTBEAT_MS = 1000;

/**
 * Lists the rows still running. The rows of commands that outlived an earlier connection are listed with this
 * connection's own (`acp-carried-launches.service.ts`): a list without them would tell Desktop they had ended.
 */
function emitBackgroundTasksSnapshot(state: DrawerState): void {
  const tasks: ActiveTaskSummary[] = [...(state.deps.carriedRows?.() ?? [])];
  for (const task of state.trackedTasks.values()) {
    if (task.taskType === "local_agent" || task.isBackgrounded) {
      tasks.push({ taskId: task.rowId, taskType: task.taskType, description: task.description });
    }
  }
  state.deps.onTurnOutput?.({
    kind: "tasks",
    running: tasks.map(({ taskId, taskType, description }) => ({
      task: taskId,
      work: taskType,
      title: description,
    })),
  });
  state.deps.writeLine(backgroundTasksChangedFrame(state.frameContext, tasks));
}

function emitStream(state: DrawerState, event: JsonRecord): void {
  state.deps.writeLine(streamEventFrame(state.frameContext, event));
}

function ensureMessage(state: DrawerState): string {
  if (state.messageId !== undefined) {
    return state.messageId;
  }
  const id = `msg_${state.deps.uuid()}`;
  state.messageId = id;
  state.messageOpenedAt = state.deps.now();
  state.blockIndex = 0;
  state.messageBlocks = [];
  emitStream(state, messageStartEvent(id, state.currentModel));
  return id;
}

/** A block of the open message is finished: kept for its frame, and written to the transcript now. */
function finishBlock(state: DrawerState, id: string, block: JsonRecord, stopReason: string | null): void {
  state.messageBlocks.push(block);
  const uuid = state.deps.uuid();
  state.lastBlockUuid = uuid;
  const message = assistantMessageOf({ id, model: state.currentModel, content: [block], stopReason });
  recordTranscript(state, { kind: "assistant", uuid, message }, "assistant");
}

/** `stopReason` is what the message ends with, as far as what closes the block tells; null while it may go on. */
function closeOpenBlock(state: DrawerState, stopReason: string | null): void {
  const { openBlock, messageId } = state;
  if (openBlock === undefined || messageId === undefined) {
    return;
  }
  state.openBlock = undefined;
  emitStream(state, blockStopEvent(openBlock.index));
  finishBlock(state, messageId, writtenBlockOf(openBlock.kind, openBlock.text), stopReason);
}

function closeMessage(state: DrawerState, stopReason: string): void {
  if (state.messageId === undefined) {
    return;
  }
  closeOpenBlock(state, stopReason);
  const id = state.messageId;
  const blocks = state.messageBlocks;
  state.messageId = undefined;
  state.messageBlocks = [];
  for (const event of messageEndEvents(stopReason)) {
    emitStream(state, event);
  }
  // The frame has the id of the message's last line, whose chain of parents holds the rest of the message.
  const uuid = state.lastBlockUuid ?? state.deps.uuid();
  state.lastBlockUuid = undefined;
  const message = assistantMessageOf({ id, model: state.currentModel, content: blocks, stopReason });
  state.deps.writeLine(assistantFrame(state.deps.owner.sessionId, message, { uuid }));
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
  state.unansweredToolUses.add(toolCallId);
  const { name: tool, title, input } = card;
  state.deps.onTurnOutput?.({ kind: "tool", call: toolCallId, tool, title, input });
  const messageId = ensureMessage(state);
  closeOpenBlock(state, "tool_use");
  const index = state.blockIndex;
  state.blockIndex += 1;
  for (const event of toolUseEvents(index, { id: toolCallId, name: tool, input })) {
    emitStream(state, event);
  }
  finishBlock(state, messageId, { type: "tool_use", id: toolCallId, name: tool, input }, "tool_use");
  return true;
}

function createDrawerState(
  deps: TurnDrawerDeps,
  onSubagentDiscoveryTimeout: (taskId: string) => void,
): DrawerState {
  return {
    deps,
    frameContext: { sessionId: deps.owner.sessionId, uuid: () => deps.uuid() },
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
    toolResultOverrides: new Map(),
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
    blockIndex: 0,
    openBlock: undefined,
    messageBlocks: [],
    lastBlockUuid: undefined,
    lastThinkingBeatAt: 0,
  };
}

export { appendChunk, closeMessage, createDrawerState, emitBackgroundTasksSnapshot, emitToolUse };
