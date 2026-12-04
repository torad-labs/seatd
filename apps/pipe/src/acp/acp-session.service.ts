import type { AcpSessionDeps, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { answerDrains, holdDrain } from "./acp-action-drain.service.ts";
import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { closeOpenCardsForHuman } from "./acp-elicitation.service.ts";
import { admitTypedLine } from "./acp-hook-admission.service.ts";
import { createHookSessionState } from "./acp-hook-runs.service.ts";
import type { PromptVerdict } from "./acp-hooks.types.ts";
import { nextRunnableActionIndex } from "./acp-inbox-steer.service.ts";
import { translatorInput } from "./acp-input-admission.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { ownedSchedulesOf } from "./acp-owned-schedule-mcp.service.ts";
import type { PeerDelivery, PeerWireMessage } from "./acp-peer.types.ts";
import { peerUserLine } from "./acp-peer-wire.policy.ts";
import { closeAcpSession, drainBeforeClose, recoverFailedAction } from "./acp-session-close.service.ts";
import { handleControlResponse, handleQueuedControl } from "./acp-session-controls.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import { finishImmediateControls, handleImmediateControl } from "./acp-session-immediate.service.ts";
import { ensureLiveSession } from "./acp-session-live.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { sessionRecordLifetime } from "./acp-session-record-lifetime.service.ts";
import { enqueueUserLine, runUserTurn } from "./acp-session-turn.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import { createTurnSteerState, steerQueuedUser } from "./acp-turn-steer.service.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * Orchestrates one Claude Desktop stream-json session over `agy acp`:
 * - waits for Desktop's `initialize` control_request so `mcpServers` (external + bridged `sdk` in-app servers) are
 *   handed to `agy` on `session/new` / `session/resume`, and answers `mcp_servers_applied: true`;
 * - keeps stdin non-blocking for `control_response` (`can_use_tool`, `mcp_message`), `interrupt`, `priority: "now"`,
 *   `cancel_async_message`, `stop_task`, `background_tasks`, and `get_context_usage` during turns;
 * - drains incoming ACP updates continuously so post-turn `invoke_subagent` completions still emit `task_notification`;
 * - keeps `<config>/sessions/<pid>.json` from startup to EOF, whether or not `agy` is live.
 */

/**
 * Controls a native session applies at once, mid-turn included, from its next model call: `agy` takes model, effort,
 * and MCP server refreshes (`session/resume`) during a turn too, and an `agy` turn can stay open for many minutes.
 */
const MID_TURN_CONTROLS: ReadonlySet<string> = new Set([
  "set_model",
  "apply_flag_settings",
  "mcp_set_servers",
  "set_mcp_servers",
  "mcp_reconnect",
]);

/** A typed prompt its hooks finished reading: `allow` with `now` interrupts a busy session, and either kicks drain. */
function onTypedLineSettled(state: AcpSessionState, line: JsonRecord, verdict: PromptVerdict): void {
  if (verdict.kind === "allow") {
    const isStillQueued = state.queuedActions.some(
      (action) => action.kind === "user" && action.line === line,
    );
    const isBusy = state.isTurnRunning || state.wakeup?.isSelfTurnActive() === true || isPromptHeld(state);
    if (isStillQueued) {
      closeOpenCardsForHuman(state, line, isBusy);
      if (stringField(line, "priority") === "now" && isBusy) {
        interruptAcpTurn(state);
      }
    }
    steerQueuedUser(state);
  }
  state.kickActions();
}

function dispatchInputLine(state: AcpSessionState, rawLine: string, sealInbox: () => void): void {
  const parsed = translatorInput(state, rawLine);
  if (parsed === undefined) {
    return;
  }
  const kind = stringField(parsed, "type");
  if (kind === "control_response") {
    handleControlResponse(state, parsed);
  } else if (kind === "control_request") {
    const requestId = stringField(parsed, "request_id");
    const request = recordField(parsed, "request");
    if (
      requestId === undefined ||
      request === undefined ||
      handleImmediateControl(state, requestId, request)
    ) {
      return;
    }
    if (state.live !== undefined && MID_TURN_CONTROLS.has(stringField(request, "subtype") ?? "")) {
      trackImmediate(state, handleQueuedControl(state, requestId, request), { requestId });
      return;
    }
    if (
      !holdDrain(state, requestId, request, {
        canInterrupt: () =>
          state.isTurnRunning &&
          state.queuedActions.length === 0 &&
          state.steer.unshown.length === 0 &&
          state.steer.activePrompt?.previous === undefined,
        sealInbox,
      })
    ) {
      state.queuedActions.push({ kind: "control", requestId, request });
    }
    state.kickActions();
  } else if (kind === "user") {
    admitTypedLine(state, parsed, (verdict: PromptVerdict): void =>
      onTypedLineSettled(state, parsed, verdict),
    );
    enqueueUserLine(state, parsed);
  }
}

async function runNextAction(state: AcpSessionState): Promise<void> {
  if (state.isClosed) {
    return;
  }
  const nextIndex = nextRunnableActionIndex(state);
  if (nextIndex < 0) {
    return;
  }
  const [next] = state.queuedActions.splice(nextIndex, 1);
  if (next === undefined) {
    return;
  }
  try {
    if (next.kind === "control") {
      await handleQueuedControl(state, next.requestId, next.request);
    } else {
      await runUserTurn(state, next);
    }
  } catch (error: unknown) {
    await recoverFailedAction(state, next, error);
  }
  await runNextAction(state);
}

function createAcpSessionState(
  deps: AcpSessionDeps,
  actions: Pick<AcpSessionState, "ensureLive" | "kickActions">,
): AcpSessionState {
  const earlySessionId = deps.launch.resume ?? deps.launch.sessionId ?? deps.uuid();
  return {
    deps,
    pendingPermissions: new Map(),
    approvedSessionPlaces: new Set(),
    pendingMcpCalls: new Map(),
    sdkManifests: new Map(),
    relayedListings: new Map(),
    relayedInitializes: new Map(),
    handedServers: [],
    desktopPrompt: undefined,
    modelIds: undefined,
    queuedActions: [],
    pendingImmediate: new Set(),
    sessionRecord: sessionRecordLifetime(deps.openSessionRecord(earlySessionId), earlySessionId),
    earlySessionId,
    steer: createTurnSteerState(),
    discovered: undefined,
    live: undefined,
    openingConnections: new Set(),
    unusableReason: undefined,
    bridge: undefined,
    bridgeOpening: undefined,
    commands: [],
    appliedMcp: [],
    ownMcpServers: deps.ownMcpServers ?? [],
    lastParsedMcp: { external: [], sdkNames: [], allNames: [], manifests: new Map() },
    mcpRefreshChain: Promise.resolve(),
    currentModel: deps.launch.model ?? `${deps.prefix}default`,
    currentEffort: deps.launch.effort,
    permissionMode: deps.launch.permissionMode,
    resumeSessionId: deps.launch.resume,
    hasEmittedSystemInit: false,
    isRosterSettled: false,
    rosterSettled: Promise.withResolvers<void>(),
    pendingHandoff: undefined,
    pendingBridgeGuidance: undefined,
    pendingSkillsRefresh: undefined,
    lastUsage: EMPTY_USAGE,
    context: { contextUsed: undefined, baseline: undefined, firstPrompt: undefined, claudeMemory: undefined },
    contextWindowOverride: undefined,
    wakeup: undefined,
    isTurnRunning: false,
    hasTurnDrawnOutput: false,
    isClosed: false,
    pendingTranscriptFlush: Promise.resolve(),
    cancellingMessageUuids: new Map(),
    hookEnv: {},
    hookState: createHookSessionState(),
    ...actions,
  };
}

function createActionDrain(
  state: AcpSessionState,
  sealInbox: () => void,
): {
  kick(): void;
  finish(): Promise<void> | undefined;
  readonly failure: Promise<never>;
} {
  let draining: Promise<void> | undefined;
  const failed = Promise.withResolvers<never>();
  const kick = (): void => {
    if (draining !== undefined || state.isClosed) {
      return;
    }
    draining = runNextAction(state).then((): void => {
      draining = undefined;
      if (nextRunnableActionIndex(state) >= 0) {
        kick();
      } else if (state.queuedActions.length === 0 && state.wakeup?.isSelfTurnActive() !== true) {
        answerDrains(state, sealInbox);
      }
    }, failed.reject);
  };
  return { kick, finish: () => draining, failure: failed.promise };
}

async function readAcpInput(
  state: AcpSessionState,
  inputLines: AsyncIterable<string>,
  sealInbox: () => void,
): Promise<void> {
  for await (const rawLine of inputLines) {
    if (state.isClosed) {
      return;
    }
    dispatchInputLine(state, rawLine, sealInbox);
  }
}

/**
 * Runs one Desktop stream-json session over `inputLines` until EOF, an error or `shutdown`. EOF first lets every action
 * Desktop submitted finish, as Claude Code finishes its turns at EOF; the end's bound for hooks starts after that.
 * `onPart` is told how to withdraw each part a forced end must not leave behind (the record, the socket and key) the
 * moment it exists, so the caller can withdraw them synchronously, however far the session got.
 */
async function runAcpSession(
  deps: AcpSessionDeps,
  inputLines: AsyncIterable<string>,
  options: { readonly shutdown?: Promise<void>; onPart?(withdraw: () => void): void } = {},
): Promise<void> {
  let isPublished = false;
  const state = createAcpSessionState(deps, {
    ensureLive: (parsedMcp: ParsedMcpServers) => ensureLiveSession(state, wakeup, parsedMcp),
    kickActions: (): void => {
      if (isPublished) {
        drain.kick();
      }
    },
  });
  state.ownedSchedules = ownedSchedulesOf(state);
  const wakeup = createWakeupCoordinator(state);
  state.wakeup = wakeup;
  const sealInbox = (): void => inbox?.beginShutdown();
  const drain = createActionDrain(state, sealInbox);
  options.onPart?.((): void => {
    // No hook starts after a forced end, and every one running is killed with its group, its env file removed.
    state.isClosed = true;
    state.ownedSchedules?.close();
    state.hookState.ending.abort();
    deps.hooks?.runner.stopSync?.();
    for (const connection of state.openingConnections) {
      connection.close();
    }
    state.openingConnections.clear();
    state.live?.connection.close();
    state.sessionRecord.removeSync();
  });
  const inbox = await deps.openPeerInbox?.(deps.peerEnv ?? {}, {
    enqueue: (message: PeerWireMessage, peerDelivery: PeerDelivery): void =>
      enqueueUserLine(state, peerUserLine(message, deps.uuid()), peerDelivery),
    log: deps.log,
  });
  if (inbox?.closeSync !== undefined) {
    options.onPart?.(inbox.closeSync);
  }
  const readSession = async (): Promise<void> => {
    await readAcpInput(state, inputLines, sealInbox);
    inbox?.beginShutdown();
    await drainBeforeClose(state, drain);
    await finishImmediateControls(state);
  };
  try {
    if (inbox !== undefined) {
      state.sessionRecord.setPeerSocket(inbox.socketPath);
    }
    // Complete publication before shutdown can remove the record, even if a signal arrived during the write.
    await state.sessionRecord.identify({ sessionId: state.earlySessionId });
    isPublished = true;
    if (nextRunnableActionIndex(state) >= 0) {
      drain.kick();
    }
    const exits = [readSession(), drain.failure];
    if (options.shutdown !== undefined) {
      exits.push(options.shutdown);
    }
    // There is one teardown, regardless of which wakeup (EOF, a signal or a failed action) wins.
    await Promise.race(exits);
  } finally {
    await closeAcpSession(state, { wakeup, inbox });
  }
}

export { runAcpSession };
