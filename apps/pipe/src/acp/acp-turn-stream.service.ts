import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { backgroundTasksChangedFrame } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { assistantFrame, streamEventFrame, thinkingTokensFrame } from "./acp-frames.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { createAppResults } from "./acp-mcp-app-results.service.ts";
import type { ActiveTaskSummary } from "./acp-task.types.ts";
import { createLifecycleLedger } from "./acp-task-lifecycle.service.ts";
import { type TranscriptLineInput, transcriptLineOf } from "./acp-transcript.policy.ts";
import type { DrawerState, TurnDrawerDeps } from "./acp-turn-drawer.types.ts";

/*
 * Streaming message and content-block emission for `acp-turn.service.ts`: opens/closes Claude `message_start`,
 * `content_block_*`, `assistant`, `task_started`, `background_tasks_changed`, `thinking_tokens`, and live
 * subagent progress frames, and appends each completed turn or queue-operation line to the Claude JSONL transcript.
 */

const THINKING_HEARTBEAT_MS = 1000;
/** Last parent UUID committed by `queueTranscript` per drawer, so compaction jumps are preserved while failures never advance `parentUuid`. */
const committedParentByDrawer = new WeakMap<DrawerState, string | null>();

const ZERO_USAGE: JsonRecord = wireObject([
  ["input_tokens", 0],
  ["output_tokens", 0],
]);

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
  state.deps.writeLine(backgroundTasksChangedFrame(state.frameContext, tasks));
}

function queueRawTranscriptLine(
  state: DrawerState,
  line: string,
  options?: { readonly isRequired: boolean },
): Promise<void> {
  const write = (): Promise<void> => state.deps.transcript.appendLine(line, options);
  const queued = state.transcriptChain.then(write, write);
  state.transcriptChain = queued.catch((error: unknown): void => {
    state.deps.log?.(`seatd-pipe: transcript append failed: ${describeError(error)}`);
  });
  if (options?.isRequired === true) {
    return queued;
  }
  return state.transcriptChain;
}

function queueTranscript(
  state: DrawerState,
  input: { readonly kind: "user" | "assistant" } & Pick<
    TranscriptLineInput,
    "uuid" | "message" | "origin" | "isMeta" | "mcpMeta"
  >,
): Promise<void> {
  const timestamp = new Date(state.deps.now()).toISOString();
  const options = { isRequired: input.origin?.kind === "peer" };
  const capturedAtCall = state.parentUuid;
  const write = async (): Promise<void> => {
    const lastCommitted = committedParentByDrawer.get(state);
    const hasExternalJump =
      state.parentUuid !== capturedAtCall &&
      (lastCommitted === undefined || state.parentUuid !== lastCommitted);
    let { parentUuid } = state;
    if (hasExternalJump) {
      parentUuid = lastCommitted ?? capturedAtCall;
    }
    const line = transcriptLineOf({
      owner: state.deps.owner,
      parentUuid,
      ...input,
      type: input.kind,
      timestamp,
    });
    await state.deps.transcript.appendLine(line, options);
    committedParentByDrawer.set(state, input.uuid);
    if (!hasExternalJump) {
      state.parentUuid = input.uuid;
    }
  };
  const queued = state.transcriptChain.then(write, write);
  state.transcriptChain = queued.catch((error: unknown): void => {
    state.deps.log?.(`seatd-pipe: transcript append failed: ${describeError(error)}`);
  });
  if (options.isRequired) {
    return queued;
  }
  return state.transcriptChain;
}

function recordTranscript(
  state: DrawerState,
  input: Parameters<typeof queueTranscript>[1],
  label: string,
): void {
  void queueTranscript(state, input).catch((error: unknown): void => {
    state.deps.log?.(`seatd-pipe: ${label} transcript write failed: ${describeError(error)}`);
  });
}

function emitStream(state: DrawerState, event: JsonRecord): void {
  state.deps.writeLine(streamEventFrame(state.frameContext, event));
}

function assistantMessageOf(
  id: string,
  model: string,
  content: readonly JsonRecord[],
  stopReason: string | null,
): JsonRecord {
  return wireObject([
    ["id", id],
    ["type", "message"],
    ["role", "assistant"],
    ["model", model],
    ["content", content],
    ["stop_reason", stopReason],
    ["stop_sequence", null],
    ["usage", ZERO_USAGE],
  ]);
}

function ensureMessage(state: DrawerState): void {
  if (state.messageId !== undefined) {
    return;
  }
  state.messageId = `msg_${state.deps.uuid()}`;
  state.messageOpenedAt = state.deps.now();
  state.blockIndex = 0;
  state.messageBlocks = [];
  emitStream(state, {
    type: "message_start",
    message: assistantMessageOf(state.messageId, state.currentModel, [], null),
  });
}

function chunkBlockOf(
  kind: "text" | "thinking",
  text: string,
): { readonly block: JsonRecord; readonly delta: JsonRecord } {
  if (kind === "text") {
    return { block: { type: "text", text }, delta: { type: "text_delta", text } };
  }
  return { block: { type: "thinking", thinking: text }, delta: { type: "thinking_delta", thinking: text } };
}

function closeOpenBlock(state: DrawerState): void {
  if (state.openBlock === undefined) {
    return;
  }
  emitStream(state, { type: "content_block_stop", index: state.openBlock.index });
  state.messageBlocks.push(chunkBlockOf(state.openBlock.kind, state.openBlock.text).block);
  state.openBlock = undefined;
}

function closeMessage(state: DrawerState, stopReason: string): void {
  if (state.messageId === undefined) {
    return;
  }
  closeOpenBlock(state);
  const id = state.messageId;
  const blocks = state.messageBlocks;
  state.messageId = undefined;
  state.messageBlocks = [];
  const delta = wireObject([
    ["stop_reason", stopReason],
    ["stop_sequence", null],
  ]);
  emitStream(
    state,
    wireObject([
      ["type", "message_delta"],
      ["delta", delta],
      ["usage", wireObject([["output_tokens", 0]])],
    ]),
  );
  emitStream(state, { type: "message_stop" });
  const uuid = state.deps.uuid();
  const message = assistantMessageOf(id, state.currentModel, blocks, stopReason);
  state.deps.writeLine(assistantFrame(state.deps.owner.sessionId, message, { uuid }));
  recordTranscript(state, { kind: "assistant", uuid, message }, "assistant");
}

function appendChunk(state: DrawerState, kind: "text" | "thinking", chunk: string): void {
  if (chunk.length === 0) {
    return;
  }
  ensureMessage(state);
  if (state.openBlock !== undefined && state.openBlock.kind !== kind) {
    closeOpenBlock(state);
  }
  if (state.openBlock === undefined) {
    const index = state.blockIndex;
    state.blockIndex += 1;
    state.openBlock = { kind, index, text: "" };
    emitStream(
      state,
      wireObject([
        ["type", "content_block_start"],
        ["index", index],
        ["content_block", chunkBlockOf(kind, "").block],
      ]),
    );
  }
  state.openBlock.text += chunk;
  state.deps.onTurnOutput?.({ kind, text: chunk });
  emitStream(state, {
    type: "content_block_delta",
    index: state.openBlock.index,
    delta: chunkBlockOf(kind, chunk).delta,
  });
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
  ensureMessage(state);
  closeOpenBlock(state);
  const index = state.blockIndex;
  state.blockIndex += 1;
  emitStream(
    state,
    wireObject([
      ["type", "content_block_start"],
      ["index", index],
      ["content_block", { type: "tool_use", id: toolCallId, name: card.name, input: {} }],
    ]),
  );
  emitStream(state, {
    type: "content_block_delta",
    index,
    delta: wireObject([
      ["type", "input_json_delta"],
      ["partial_json", JSON.stringify(card.input)],
    ]),
  });
  emitStream(state, { type: "content_block_stop", index });
  state.messageBlocks.push({ type: "tool_use", id: toolCallId, name: card.name, input: card.input });
  return true;
}

function createDrawerState(
  deps: TurnDrawerDeps,
  onSubagentDiscoveryTimeout: (taskId: string) => void,
): DrawerState {
  return {
    deps,
    frameContext: { sessionId: deps.owner.sessionId, uuid: () => deps.uuid() },
    apps: createAppResults(),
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
    lastThinkingBeatAt: 0,
  };
}

export {
  appendChunk,
  closeMessage,
  createDrawerState,
  emitBackgroundTasksSnapshot,
  emitToolUse,
  queueRawTranscriptLine,
  queueTranscript,
  recordTranscript,
};
