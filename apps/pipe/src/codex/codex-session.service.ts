import type { JsonRecord } from "../acp/acp.types.ts";
import { answerDrains } from "../acp/acp-action-drain.service.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { controlError } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { translatorInput } from "../acp/acp-input-admission.service.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { folderFrom } from "../acp/acp-permission-rule.policy.ts";
import { messageTextOf } from "../acp/acp-transcript.policy.ts";
import type { CodexSessionDeps, CodexState, QueuedCodexAction } from "./codex.types.ts";
import { closeAsides } from "./codex-aside.service.ts";
import { withdrawAsks, withdrawTurnAsks } from "./codex-asks.service.ts";
import { tellCodexCommandLifecycle } from "./codex-command-lifecycle.service.ts";
import { settlePendingMcp } from "./codex-events.service.ts";
import { stopRunningTurn } from "./codex-interrupt.service.ts";
import { settleCodexRestart } from "./codex-open.service.ts";
import { CODEX_DEFAULT_CONTEXT_WINDOW } from "./codex-protocol.policy.ts";
import { dispatchCodexControl, serveQueuedCodexControl } from "./codex-request-dispatch.service.ts";
import type { CodexRestarts } from "./codex-restart.types.ts";
import { sendCodexMessageNowByUuid } from "./codex-send-now.service.ts";
import { handleCodexControlResponse } from "./codex-session-controls.service.ts";
import { recordUnrecordedStops } from "./codex-stopped.service.ts";
import { emitTurnError, runCodexUserTurn } from "./codex-user-turn.service.ts";

/*
 * Main session loop for `seatd-pipe --codex`: queues turns, hands each control request to the decision table
 * (`codex-request-dispatch.service.ts`), takes `priority: "now"` as Send now (`codex-send-now.policy.ts`), and gives
 * each message to Codex in turn (`codex-user-turn.service.ts`).
 */

function enqueueCodexUser(state: CodexState, parsed: JsonRecord, kick: () => void): void {
  const uuid = stringField(parsed, "uuid") ?? state.deps.uuid();
  if (stringField(parsed, "priority") === "now") {
    // Sent now: it waits like any message, then goes as far forward as Send now takes a waiting one.
    state.queued.push({ kind: "user", line: parsed, uuid, isQueued: false });
    sendCodexMessageNowByUuid(state, uuid);
    kick();
    return;
  }
  const isQueued = state.isTurnRunning;
  state.queued.push({ kind: "user", line: parsed, uuid, isQueued });
  tellCodexCommandLifecycle(state, { line: parsed, uuid, lifecycle: "queued" });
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
  const parsed = translatorInput(state, rawLine, (): void =>
    state.deps.log("seatd-pipe --codex: ignoring malformed input line (SyntaxError)"),
  );
  if (parsed === undefined) {
    return;
  }
  const kind = stringField(parsed, "type");
  if (kind === "control_response") {
    handleCodexControlResponse(state, parsed);
  } else if (kind === "control_request") {
    dispatchCodexControl(state, parsed, kick);
  } else if (kind === "user") {
    enqueueCodexUser(state, parsed, kick);
  }
}

async function runQueuedCodexAction(state: CodexState, next: QueuedCodexAction): Promise<void> {
  try {
    if (next.kind === "control") {
      await serveQueuedCodexControl(state, next);
    } else {
      await runCodexUserTurn(state, next);
    }
  } catch (error: unknown) {
    const message = describeError(error);
    state.deps.log(`seatd-pipe --codex: queued ${next.kind} action failed: ${message}`);
    state.isTurnRunning = false;
    state.activeTurnId = undefined;
    state.activeTurnStarted = undefined;
    state.activeTurnDone = undefined;
    state.isInterruptAsked = false;
    withdrawTurnAsks(state);
    if (next.kind === "control") {
      state.deps.writeLine(controlError(next.requestId, message));
    } else {
      emitTurnError(state, next.uuid, message);
    }
    state.inFlight = undefined;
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
    await settleCodexRestart(state);
    return;
  }
  await runQueuedCodexAction(state, next);
  await runNextCodexAction(state);
}

/** The folders the session was started with besides its own (`--add-dir`); a relative one is within its own. */
function addedFoldersOf({ cwd, launch }: CodexSessionDeps): readonly string[] {
  return launch.addDirs.map((folder) => folderFrom(cwd, folder));
}

/** What a session holds of restarts as it starts: no change waits, none is under way, nothing is asked or answered. */
function noRestarts(): CodexRestarts {
  return { restartWaiters: [], restarting: undefined, restartQuestion: undefined, restartChoice: undefined };
}

function createCodexState(deps: CodexSessionDeps): CodexState {
  const earlySessionId = deps.launch.resume ?? deps.launch.sessionId ?? deps.uuid();
  return {
    deps,
    pendingAsks: new Map(),
    pendingMcp: new Map(),
    outputs: new Map(),
    taskCalls: new Map(),
    sdkManifests: new Map(),
    queued: [],
    sessionRecord: deps.openSessionRecord(earlySessionId),
    earlySessionId,
    live: undefined,
    asides: new Set(),
    unusableReason: undefined,
    bridge: undefined,
    mcpServers: { external: [], sdkNames: [], allNames: [], manifests: new Map() },
    mcpOff: new Set(),
    openedMcp: new Map(),
    codexServerNames: new Map(),
    ...noRestarts(),
    cwd: deps.cwd,
    addedFolders: addedFoldersOf(deps),
    permissionFolders: [],
    resumeSessionId: deps.launch.resume,
    resumeThreadId: undefined,
    isThreadLeft: false,
    hasEmittedSystemInit: false,
    queuedUntold: [],
    hasAnsweredInitialize: false,
    currentModel: deps.launch.model ?? `${deps.prefix}default`,
    effort: deps.launch.effort,
    permissionMode: deps.launch.permissionMode,
    pendingHandoff: undefined,
    desktopGuidance: undefined,
    stoppedAhead: [],
    stoppedUnrecorded: [],
    gatewayModelsNote: undefined,
    activeTurnId: undefined,
    activeTurnStarted: undefined,
    isInterruptAsked: false,
    activeTurnDone: undefined,
    lastUsage: EMPTY_USAGE,
    preCompactionTokens: undefined,
    compactions: { hasItems: false, lastVia: undefined, lastTurnId: undefined },
    contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW,
    isTurnRunning: false,
    isDesktopInputClosed: false,
    isClosed: false,
    wake: (): void => undefined,
  };
}

/** No more Desktop replies can arrive, even if queued turns still have work to do. */
function closeDesktop(state: CodexState): void {
  if (state.isDesktopInputClosed) {
    return;
  }
  state.isDesktopInputClosed = true;
  withdrawAsks(state);
  settlePendingMcp(state);
  closeAsides(state);
}

function stopOnSignal(state: CodexState): void {
  closeDesktop(state);
  state.queued.length = 0;
  stopRunningTurn(state);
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
          // A message stopped as the last restart ended was left for the next one to record.
          await recordUnrecordedStops(state, live);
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
  // Asked for while a run was on, which may have been past looking at what changed.
  let isAnotherOwed = false;
  const drain = async (): Promise<void> => {
    isAnotherOwed = false;
    await runNextCodexAction(state);
    state.restarting = undefined;
    if (isAnotherOwed || state.queued.length > 0) {
      await drain();
      return;
    }
    drainTask = undefined;
    if (state.deps.shutdown?.aborted !== true) {
      answerDrains(state);
    }
  };
  const kick = (): void => {
    if (drainTask !== undefined) {
      isAnotherOwed = true;
      return;
    }
    drainTask = drain();
  };
  state.wake = kick;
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
