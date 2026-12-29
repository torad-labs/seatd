import type { AcpSessionDeps, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { answerDrains } from "./acp-action-drain.service.ts";
import { closeOpenCardsForHuman } from "./acp-card-settle.service.ts";
import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { tellStateAfterMessage } from "./acp-desktop-state.service.ts";
import { admitTypedLine } from "./acp-hook-admission.service.ts";
import { createHookSessionState } from "./acp-hook-runs.service.ts";
import { nextRunnableActionIndex } from "./acp-inbox-steer.service.ts";
import { fromClient, readAgyInput } from "./acp-input-admission.service.ts";
import { createInteractionTrace } from "./acp-interaction.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { leftOutLaunchServerLines } from "./acp-mcp.policy.ts";
import { EMPTY_SHARE } from "./acp-mcp-share.policy.ts";
import { ownedSchedulesOf } from "./acp-owned-schedule-mcp.service.ts";
import type { PeerDelivery, PeerWireMessage } from "./acp-peer.types.ts";
import { peerUserLine } from "./acp-peer-wire.policy.ts";
import { createQueue, releaseReadyHead, removeFromQueue } from "./acp-scheduler.service.ts";
import {
  closeAcpSession,
  drainBeforeClose,
  forceCloseSession,
  recoverFailedAction,
} from "./acp-session-close.service.ts";
import { createSessionCollections } from "./acp-session-collections.service.ts";
import {
  dispatchControlRequest,
  handleControlResponse,
  handleQueuedControl,
  serveReadyControl,
} from "./acp-session-controls.service.ts";
import { interruptAgyTurn } from "./acp-session-detach.service.ts";
import { finishImmediateControls } from "./acp-session-immediate.service.ts";
import { ensureLiveSession } from "./acp-session-live.service.ts";
import { type AcpSessionState, noteServing, type QueuedControlAction } from "./acp-session-mcp.service.ts";
import { withPendingControls } from "./acp-session-pending-controls.service.ts";
import { sessionRecordLifetime } from "./acp-session-record-lifetime.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";
import { enqueueUserLine, runUserTurn } from "./acp-session-turn.service.ts";
import { isTurnInProgress } from "./acp-turn-progress.service.ts";
import { createTurnSteerState, steerQueuedUser } from "./acp-turn-steer.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/* One Desktop stream-json session. Keep stdin responsive to control replies and interrupts during turns. */

/**
 * The queued message `line` was sent as, by the line or its hooks' admission: Send now queues a copy of the line at
 * priority "now" under the same admission (`acp-send-now.service.ts`).
 */
function queuedEntryOf(state: AcpSessionState, line: JsonRecord): QueuedUserAction | undefined {
  const { admissions } = state.hookState;
  const admission = admissions.get(line);
  const isSent = (queued: JsonRecord): boolean =>
    queued === line || (admission !== undefined && admissions.get(queued) === admission);
  return state.queuedActions.find(
    (action): action is QueuedUserAction => action.kind === "user" && isSent(action.line),
  );
}

/** Whether `queued`, sent now, owes a stop to the work running: the work it was sent during (`stopsFor`), still running. */
function stopsRunningWork(state: AcpSessionState, queued: QueuedUserAction): boolean {
  const isSameWork = queued.stopsFor !== undefined && state.dispatching?.entry === queued.stopsFor.work;
  return isTurnInProgress(state) && isSameWork;
}

/** All inputs wait for the same mode. Only a typed message can close a card or interrupt. */
function admitUser(state: AcpSessionState, line: JsonRecord, delivery?: PeerDelivery): void {
  admitTypedLine(state, line, (verdict): void => {
    if (verdict.kind === "block") {
      delivery?.drop(verdict.reason);
    } else {
      const queued = queuedEntryOf(state, line);
      if (queued !== undefined && delivery === undefined) {
        closeOpenCardsForHuman(state, queued.line);
        if (stopsRunningWork(state, queued)) {
          interruptAgyTurn(state);
        }
      }
      steerQueuedUser(state);
    }
    state.kickActions();
  });
  enqueueUserLine(state, line, delivery);
}

function dispatchInputLine(
  state: AcpSessionState,
  parsed: JsonRecord | undefined,
  sealInbox: () => void,
): void {
  if (parsed === undefined) {
    return;
  }
  const kind = stringField(parsed, "type");
  if (kind === "control_response") {
    handleControlResponse(state, parsed);
  } else if (kind === "control_request") {
    dispatchControlRequest(state, parsed, sealInbox);
  } else if (kind === "user") {
    state.wakeup?.onHostMessage(parsed);
    admitUser(state, parsed);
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
  const next = state.queuedActions[nextIndex];
  if (next === undefined || !removeFromQueue(state, next)) {
    return;
  }
  try {
    if (next.kind === "user") {
      state.dispatching = { entry: next, phase: "taken" };
      await runUserTurn(state, next);
    } else if (next.beginMode === undefined) {
      // A repeat while the runner is opening agy is the same change, just as when served in place.
      const served = noteServing(state, next.requestId, next.request);
      await handleQueuedControl(state, next.requestId, next.request).finally(served);
    } else {
      next.beginMode();
    }
  } catch (error: unknown) {
    await recoverFailedAction(state, next, error);
  } finally {
    state.dispatching = undefined;
  }
  if (next.kind === "user") {
    tellStateAfterMessage(state);
  }
  await runNextAction(state);
}

function createAcpSessionState(
  rawDeps: AcpSessionDeps,
  actions: Pick<AcpSessionState, "ensureLive" | "kickActions" | "serveReadyControl" | "wakeAfterCards">,
): AcpSessionState {
  const earlySessionId = rawDeps.launch.resume ?? rawDeps.launch.sessionId ?? rawDeps.uuid();
  const deps = withPendingControls(rawDeps);
  return {
    ...createSessionCollections(),
    deps,
    cwd: deps.cwd,
    addedFolders: [],
    mcpShare: deps.mcpShare ?? EMPTY_SHARE,
    handedServers: [],
    desktopPrompt: undefined,
    modelIds: undefined,
    queuedActions: createQueue(),
    pendingImmediate: new Set(),
    sessionRecord: sessionRecordLifetime(deps.openSessionRecord(earlySessionId), earlySessionId),
    earlySessionId,
    steer: createTurnSteerState(),
    interaction: createInteractionTrace({ source: earlySessionId, observe: deps.observeInteraction }),
    discovered: undefined,
    live: undefined,
    openingConnections: new Set(),
    unusableReason: undefined,
    bridge: undefined,
    bridgeOpening: undefined,
    appliedMcp: [],
    ownMcpServers: deps.ownMcpServers ?? [],
    lastParsedMcp: { external: [], sdkNames: [], allNames: [], manifests: new Map() },
    mcpRefreshChain: Promise.resolve(),
    currentModel: deps.launch.model ?? `${deps.prefix}default`,
    currentEffort: deps.launch.effort,
    permissionMode: deps.launch.permissionMode,
    resumeSessionId: deps.launch.resume,
    hasEmittedSystemInit: false,
    pendingHandoff: undefined,
    pendingSkillsRefresh: undefined,
    lastUsage: EMPTY_USAGE,
    context: { contextUsed: undefined, baseline: undefined, firstPrompt: undefined, claudeMemory: undefined },
    wakeup: undefined,
    isTurnRunning: false,
    isFinalizingTurn: false,
    hasTurnDrawnOutput: false,
    isClosed: false,
    pendingTranscriptFlush: Promise.resolve(),
    cancellingMessageUuids: new Map(),
    hookEnv: {},
    hookState: createHookSessionState(),
    ...actions,
  };
}

/** What waits for the cards, woken once the last one closed: a message into the running turn, its end, the runner. */
function wakeWaitingOnCards(state: AcpSessionState): void {
  steerQueuedUser(state);
  state.wakeup?.onTurnReadyToEnd();
  state.kickActions();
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
    releaseReadyHead(state);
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

type TakeLine = (line: string, original?: JsonRecord) => void;
interface SessionOptions {
  readonly shutdown?: Promise<void>;
  onPart?(withdraw: () => void): void;
  bindInput?(dispatch: TakeLine): TakeLine;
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
  options: SessionOptions = {},
): Promise<void> {
  let isPublished = false;
  const state = createAcpSessionState(deps, {
    ensureLive: (parsedMcp: ParsedMcpServers) => ensureLiveSession(state, wakeup, parsedMcp),
    kickActions: (): void => {
      if (isPublished) {
        drain.kick();
      }
    },
    serveReadyControl: (action: QueuedControlAction): boolean => serveReadyControl(state, action),
    wakeAfterCards: (): void => wakeWaitingOnCards(state),
  });
  for (const line of leftOutLaunchServerLines(deps.launch.mcpConfigs)) {
    deps.log(line);
  }
  tellSettings(state);
  state.ownedSchedules = ownedSchedulesOf(state);
  const wakeup = createWakeupCoordinator(state);
  state.wakeup = wakeup;
  const sealInbox = (): void => inbox?.beginShutdown();
  const drain = createActionDrain(state, sealInbox);
  options.onPart?.(() => forceCloseSession(state));
  const inbox = await deps.openPeerInbox?.(deps.peerEnv ?? {}, {
    enqueue: (message: PeerWireMessage, delivery: PeerDelivery): void =>
      admitUser(state, peerUserLine(message, deps.uuid(), { isWorking: isTurnInProgress(state) }), delivery),
    log: deps.log,
  });
  if (inbox !== undefined) {
    options.onPart?.(inbox.closeSync);
  }
  const readSession = async (): Promise<void> => {
    const dispatch = (line: string, original?: JsonRecord): void => {
      if (!state.isClosed) {
        dispatchInputLine(state, fromClient(state, line, original), sealInbox);
      }
    };
    await readAgyInput(state, inputLines, options.bindInput?.(dispatch) ?? dispatch);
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
