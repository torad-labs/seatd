import type { JsonRecord } from "../acp/acp.types.ts";
import { answerDrains, holdDrain } from "../acp/acp-action-drain.service.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { controlError } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { errorResultFrame, userReplayFrame } from "../acp/acp-frames.policy.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { messageTextOf } from "../acp/acp-transcript.policy.ts";
import type { CodexSessionDeps, CodexState, LiveCodex, QueuedCodexAction } from "./codex.types.ts";
import { dropApprovals, settlePendingMcp } from "./codex-events.service.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { CODEX_DEFAULT_CONTEXT_WINDOW } from "./codex-protocol.policy.ts";
import {
  handleCodexControlResponse,
  handleImmediateCodexControl,
  handleQueuedCodexControl,
  interruptCodexTurn,
  requestCodexInterrupt,
} from "./codex-session-controls.service.ts";
import { ensureHandoffForTurn, executeUserTurn } from "./codex-turn.service.ts";

/*
 * Main session loop and user turn execution for `seatd-pipe --codex`: queues turns and controls, supports
 * `priority: "now"` via `turn/interrupt`, runs cross-model silent handoffs, and persists transcripts + thread maps.
 */

function emitTurnError(state: CodexState, uuid: string, reason: string): void {
  const frame = errorResultFrame(
    // The session the seat last ran, once one opened; until then the one it was started as.
    { sessionId: state.resumeSessionId ?? state.earlySessionId, uuid: () => state.deps.uuid() },
    reason,
  );
  state.deps.writeLine({ ...frame, ...Object.fromEntries([["user_message_uuid", uuid]]) });
}

async function liveForTurn(state: CodexState, uuid: string): Promise<LiveCodex | undefined> {
  const live = await ensureLiveCodex(state, {
    external: [],
    sdkNames: [],
    allNames: [],
    manifests: new Map(),
  });
  if (live === undefined) {
    emitTurnError(state, uuid, state.unusableReason ?? "codex is unavailable");
  }
  return live;
}

async function runCodexUserTurn(
  state: CodexState,
  entry: Extract<QueuedCodexAction, { readonly kind: "user" }>,
): Promise<void> {
  const initial = await liveForTurn(state, entry.uuid);
  if (initial === undefined) {
    return;
  }
  if (entry.isQueued) {
    initial.drawer.recordQueueOperation({
      operation: "dequeue",
      commandUuid: entry.uuid,
      content: undefined,
      reason: undefined,
    });
  }
  const live = await ensureHandoffForTurn(state, initial, {
    reopen: () => liveForTurn(state, entry.uuid),
    emitError: (reason: string) => emitTurnError(state, entry.uuid, reason),
  });
  if (live === undefined || state.deps.shutdown?.aborted === true) {
    return;
  }
  const message = recordField(entry.line, "message") ?? { role: "user", content: "" };
  state.deps.writeLine(userReplayFrame(live.sessionId, entry.line, { uuid: entry.uuid }));
  live.drawer.recordUser(entry.uuid, message, { origin: recordField(entry.line, "origin") });
  await executeUserTurn(state, live, message);
}

function enqueueCodexUser(state: CodexState, parsed: JsonRecord, kick: () => void): void {
  const uuid = stringField(parsed, "uuid") ?? state.deps.uuid();
  if (stringField(parsed, "priority") === "now" && state.isTurnRunning) {
    state.queued.unshift({ kind: "user", line: parsed, uuid, isQueued: false });
    interruptCodexTurn(state);
    kick();
    return;
  }
  const isQueued = state.isTurnRunning;
  state.queued.push({ kind: "user", line: parsed, uuid, isQueued });
  if (isQueued && state.live !== undefined) {
    state.live.drawer.recordQueueOperation({
      operation: "enqueue",
      commandUuid: uuid,
      content: messageTextOf(recordField(parsed, "message")),
      reason: undefined,
      origin: recordField(parsed, "origin"),
    });
  }
  kick();
}

function dispatchCodexLine(state: CodexState, rawLine: string, kick: () => void): void {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      // Log only the error name, never SyntaxError.message, which can echo fragments of private stdin lines.
      state.deps.log(`seatd-pipe --codex: ignoring malformed input line (${error.name})`);
      return;
    }
    throw error;
  }
  if (!isJsonRecord(parsed)) {
    return;
  }
  const kind = stringField(parsed, "type");
  if (kind === "control_response") {
    handleCodexControlResponse(state, parsed);
  } else if (kind === "control_request") {
    const requestId = stringField(parsed, "request_id");
    const request = recordField(parsed, "request");
    if (
      requestId !== undefined &&
      request !== undefined &&
      !handleImmediateCodexControl(state, requestId, request)
    ) {
      if (!holdDrain(state, requestId, request)) {
        state.queued.push({ kind: "control", requestId, request });
      }
      kick();
    }
  } else if (kind === "user") {
    enqueueCodexUser(state, parsed, kick);
  }
}

async function runQueuedCodexAction(state: CodexState, next: QueuedCodexAction): Promise<void> {
  try {
    if (next.kind === "control") {
      await handleQueuedCodexControl(state, next.requestId, next.request);
    } else {
      await runCodexUserTurn(state, next);
    }
  } catch (error: unknown) {
    const message = describeError(error);
    state.deps.log(`seatd-pipe --codex: queued ${next.kind} action failed: ${message}`);
    state.isTurnRunning = false;
    state.activeTurnId = undefined;
    state.activeTurnDone = undefined;
    state.isInterruptAsked = false;
    dropApprovals(state);
    if (next.kind === "control") {
      state.deps.writeLine(controlError(next.requestId, message));
    } else {
      emitTurnError(state, next.uuid, message);
    }
    await state.sessionRecord
      .write({ isBusy: false, sessionId: state.resumeSessionId ?? state.earlySessionId })
      .catch((recordError: unknown) => {
        state.deps.log(
          `seatd-pipe --codex: failed to mark session idle after action error: ${describeError(recordError)}`,
        );
      });
  }
}

async function runNextCodexAction(state: CodexState): Promise<void> {
  const next = state.queued.shift();
  if (next === undefined) {
    return;
  }
  await runQueuedCodexAction(state, next);
  await runNextCodexAction(state);
}

function createCodexState(deps: CodexSessionDeps): CodexState {
  const earlySessionId = deps.launch.resume ?? deps.launch.sessionId ?? deps.uuid();
  return {
    deps,
    pendingApprovals: new Map(),
    pendingMcp: new Map(),
    sdkManifests: new Map(),
    queued: [],
    sessionRecord: deps.openSessionRecord(earlySessionId),
    earlySessionId,
    live: undefined,
    unusableReason: undefined,
    bridge: undefined,
    appliedMcp: [],
    lastParsedMcp: { external: [], sdkNames: [], allNames: [], manifests: new Map() },
    resumeSessionId: deps.launch.resume,
    resumeThreadId: undefined,
    hasEmittedSystemInit: false,
    hasAnsweredInitialize: false,
    currentModel: deps.launch.model ?? `${deps.prefix}default`,
    effort: deps.launch.effort,
    permissionMode: deps.launch.permissionMode,
    pendingHandoff: undefined,
    pendingGuidance: undefined,
    gatewayModelsNote: undefined,
    activeTurnId: undefined,
    isInterruptAsked: false,
    activeTurnDone: undefined,
    lastUsage: EMPTY_USAGE,
    preCompactionTokens: undefined,
    compactions: { hasItems: false, lastVia: undefined, lastTurnId: undefined },
    contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW,
    isTurnRunning: false,
    isDesktopInputClosed: false,
    isClosed: false,
  };
}

/** No more Desktop replies can arrive, even if queued turns still have work to do. */
function closeDesktop(state: CodexState): void {
  if (state.isDesktopInputClosed) {
    return;
  }
  state.isDesktopInputClosed = true;
  dropApprovals(state);
  settlePendingMcp(state);
}

function stopOnSignal(state: CodexState): void {
  closeDesktop(state);
  state.queued.length = 0;
  requestCodexInterrupt(state);
}

async function closeCodexSession(state: CodexState, drainTask: Promise<void> | undefined): Promise<void> {
  closeDesktop(state);
  try {
    await drainTask;
  } finally {
    state.isClosed = true;
    state.bridge?.close();
    try {
      const { live } = state;
      if (live !== undefined) {
        live.drawer.close();
        try {
          await live.drawer.flushTranscript();
        } finally {
          live.connection.close();
        }
      }
    } finally {
      await state.sessionRecord.remove();
    }
  }
}

/** Runs one Claude Desktop stream-json session backed by `codex app-server`. */
async function runCodexSession(deps: CodexSessionDeps, inputLines: AsyncIterable<string>): Promise<void> {
  if (deps.shutdown?.aborted === true) {
    return;
  }
  const state = createCodexState(deps);
  const onSignal = (): void => stopOnSignal(state);
  deps.shutdown?.addEventListener("abort", onSignal, { once: true });
  let drainTask: Promise<void> | undefined;
  const kick = (): void => {
    if (drainTask !== undefined) {
      return;
    }
    drainTask = runNextCodexAction(state).finally(() => {
      drainTask = undefined;
      if (state.queued.length > 0) {
        kick();
      } else if (state.deps.shutdown?.aborted !== true) {
        answerDrains(state);
      }
    });
  };
  try {
    // The record exists before Codex answers initialize, so the daemon can find this process meanwhile.
    await state.sessionRecord.write({ isBusy: false, sessionId: state.earlySessionId });
    for await (const rawLine of inputLines) {
      if (state.isDesktopInputClosed) {
        break;
      }
      dispatchCodexLine(state, rawLine, kick);
    }
  } finally {
    try {
      await closeCodexSession(state, drainTask);
    } finally {
      deps.shutdown?.removeEventListener("abort", onSignal);
    }
  }
}

export { runCodexSession };
