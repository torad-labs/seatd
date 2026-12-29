import { answerDrains } from "./acp-action-drain.service.ts";
import { controlError } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { errorResultFrame } from "./acp-frames.policy.ts";
import { runSessionEnd } from "./acp-hooks.service.ts";
import { nextRunnableActionIndex } from "./acp-inbox-steer.service.ts";
import { settlePendingMcpCalls } from "./acp-mcp-forward.service.ts";
import type { PeerInbox } from "./acp-peer.types.ts";
import { servedChangeOf } from "./acp-served-change.service.ts";
import { drawDrop } from "./acp-session-backend-drop.service.ts";
import { closeSdkBridge } from "./acp-session-bridge.service.ts";
import {
  dropCards,
  dropPendingPermissions,
  flushPendingDeadAcpSession,
} from "./acp-session-detach.service.ts";
import { finishImmediateControls } from "./acp-session-immediate.service.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import { answerPendingControls } from "./acp-session-pending-controls.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { isAnsweredAsStopped } from "./acp-stop-unsent.service.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { endSteerableTurn } from "./acp-turn-steer.service.ts";
import { askAllHeld } from "./acp-waiting-asks.service.ts";

/*
 * EOF draining, failed-action isolation, and step-isolated teardown for `acp-session.service.ts`.
 * Every teardown step runs inside its own try/catch so one failing cleanup never skips closing `agy`,
 * `openingConnections`, immediate controls, the loopback SDK bridge, or `SessionEnd` hooks.
 */

async function recoverFailedAction(
  state: AcpSessionState,
  action: QueuedAction,
  error: unknown,
): Promise<void> {
  const message = describeError(error);
  state.deps.log(`seatd-pipe: queued ${action.kind} action failed: ${message}`);
  dropCards(state);
  moveTurn(state, "ended");
  endSteerableTurn(state);
  const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  // A message a Stop reached before `agy` was given it is answered as stopped, whatever failed after the Stop.
  const isStopped = action.kind === "user" && isAnsweredAsStopped(state, action);
  if (action.kind === "user") {
    state.interaction.settleInput(action.uuid, { status: "dropped", reason: message });
  }
  if (!(state.isClosed || isStopped)) {
    if (action.kind === "control") {
      state.deps.writeLine(controlError(action.requestId, message));
    } else if (action.peerDelivery === undefined) {
      state.deps.writeLine(
        errorResultFrame({ sessionId, uuid: () => state.deps.uuid() }, message, action.uuid),
      );
    } else {
      action.peerDelivery.drop(message);
    }
  }
  // Writing a turn's end can have failed before what a subagent asked meanwhile was asked, and `agy` waits for it.
  askAllHeld(state);
  await state.sessionRecord.setWorking("prompt", false).catch((writeError: unknown): void => {
    state.deps.log(
      `seatd-pipe: could not clear busy record after failed action: ${describeError(writeError)}`,
    );
  });
}

/**
 * A card or a check of Desktop's that `agy`'s call opened between turns since the drain began: no one can answer it once
 * Desktop's input is closed, so the drain goes round again and refuses it, as it refused those open when it began.
 */
function isCardOpenBetweenTurns(state: AcpSessionState): boolean {
  return !state.isTurnRunning && (state.pendingPermissions.size > 0 || state.pendingHookCalls.size > 0);
}

async function drainBeforeClose(
  state: AcpSessionState,
  drain: { kick(): void; finish(): Promise<void> | undefined },
): Promise<void> {
  if (state.isClosed) {
    return;
  }
  // Desktop's input is closed, so no one can answer a card now: one left open between turns, which no turn's end will
  // close, holds no message waiting behind it (`nextRunnableActionIndex`), nor a mode change waiting behind that
  // message, which an admission may wait for; `agy` is told no, as the close would.
  if (!state.isTurnRunning) {
    dropCards(state, "all-over");
    state.kickActions();
  }
  const { admitting } = state.hookState;
  await admitting.catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: hook admission wait failed at EOF: ${describeError(error)}`);
  });
  if (state.isClosed) {
    return;
  }
  if (nextRunnableActionIndex(state) >= 0) {
    drain.kick();
  }
  const pending = drain.finish();
  if (pending !== undefined) {
    await pending;
  }
  // A change on its way to `agy` holds what waits behind it until `agy` is sent it, within the reply grace; a
  // message waiting behind it still reaches `agy`, so while one waits the change is waited for without a limit.
  // A change that waits for `agy`'s work to end is not one of these (`servedChangeOf`): the session closes now.
  const served = servedChangeOf(state);
  if (served !== undefined) {
    if (state.queuedActions.some((action) => action.kind === "user")) {
      await served;
    } else {
      await Promise.race([served, finishImmediateControls(state)]);
    }
  }
  if (
    !state.isClosed &&
    (state.hookState.admitting !== admitting ||
      drain.finish() !== undefined ||
      (served !== undefined && servedChangeOf(state) !== served) ||
      nextRunnableActionIndex(state) >= 0 ||
      isCardOpenBetweenTurns(state))
  ) {
    await drainBeforeClose(state, drain);
  }
}

function runCloseStep(log: (line: string) => void, label: string, step: () => void): void {
  try {
    step();
  } catch (error: unknown) {
    log(`seatd-pipe: close step (${label}) failed: ${describeError(error)}`);
  }
}

async function runAsyncCloseStep(
  log: (line: string) => void,
  label: string,
  step: () => Promise<void> | undefined,
): Promise<void> {
  try {
    await step();
  } catch (error: unknown) {
    log(`seatd-pipe: close step (${label}) failed: ${describeError(error)}`);
  }
}

/**
 * Closes the live `agy`. In order, the transcript is flushed first and `agy` is then asked to end. A translator
 * whose launcher is gone has nobody to wait for: `agy` is ended at once through the process handle the connection
 * holds, and the connection is closed before the transcript is flushed, so neither outlives a stalled write. The
 * commands `agy` ran lead groups of their own and are not touched; their launch records are kept.
 */
async function closeLive(
  state: AcpSessionState,
  live: NonNullable<AcpSessionState["live"]>,
  isParentGone: boolean,
): Promise<void> {
  const { log } = state.deps;
  runCloseStep(log, "drawer close", (): void => live.drawer.close());
  if (isParentGone) {
    runCloseStep(log, "end live agy", (): void => live.connection.kill?.());
    runCloseStep(log, "close live agy", (): void => live.connection.close());
  }
  await runAsyncCloseStep(log, "flush transcript", (): Promise<void> => live.drawer.flushTranscript());
  if (!isParentGone) {
    runCloseStep(log, "close live agy", (): void => live.connection.close());
  }
}

async function closeAcpSession(
  state: AcpSessionState,
  options: { readonly wakeup: WakeupCoordinator; readonly inbox: PeerInbox | undefined },
): Promise<void> {
  const { log } = state.deps;
  runCloseStep(log, "draw withheld lines", (): void => options.wakeup.drawWithheld());
  // A turn waiting to go on past a dropped call ends here: its transcript says why while it still can.
  runCloseStep(log, "draw what agy said of a dropped call", (): void => drawDrop(state));
  // Nothing runs after the close, so a drain the launcher is waiting on is answered now, whatever was still running.
  runCloseStep(log, "answer drains", (): void => answerDrains(state));
  state.isClosed = true;
  state.promptStop?.backoff?.end();
  flushPendingDeadAcpSession(state);
  runCloseStep(log, "inbox beginShutdown", (): void => options.inbox?.beginShutdown());
  runCloseStep(log, "wakeup close", (): void => options.wakeup.close());
  runCloseStep(log, "close owned schedules", (): void => state.ownedSchedules?.close());
  runCloseStep(log, "end steerable turn", (): void => endSteerableTurn(state));
  runCloseStep(log, "settle pending MCP calls", (): void => settlePendingMcpCalls(state));
  runCloseStep(log, "drop pending permissions", (): void => {
    dropPendingPermissions(state, "all-over");
    tellSessionState(state);
  });
  runCloseStep(log, "close SDK bridge", (): void => closeSdkBridge(state));
  const { live } = state;
  state.live = undefined;
  if (live !== undefined) {
    state.interaction.retire(live.connection);
  }
  const isParentGone = state.deps.isLauncherGone?.() === true;
  if (live !== undefined) {
    await closeLive(state, live, isParentGone);
  }
  // An `agy` still answering `initialize`, or one whose open failed, is in no live session: closing ends its child.
  for (const connection of state.openingConnections) {
    if (isParentGone) {
      runCloseStep(log, "end opening agy", (): void => connection.kill?.());
    }
    runCloseStep(log, "close opening agy", (): void => connection.close());
  }
  state.openingConnections.clear();
  await runAsyncCloseStep(log, "remove session record", (): Promise<void> => state.sessionRecord.remove());
  await runAsyncCloseStep(log, "close peer inbox", (): Promise<void> | undefined => options.inbox?.close());
  // A stuck skill scan or hook must not keep the record, socket or key alive.
  await runAsyncCloseStep(
    log,
    "finish immediate controls",
    (): Promise<void> => finishImmediateControls(state),
  );
  runCloseStep(log, "answer pending controls", (): void => answerPendingControls(state));
  runCloseStep(log, "final close SDK bridge", (): void => closeSdkBridge(state));
  await runAsyncCloseStep(log, "run SessionEnd hooks", (): Promise<void> => runSessionEnd(state));
}

function forceCloseSession(state: AcpSessionState): void {
  // No hook starts after a forced end, and every one running is killed with its group, its env file removed.
  state.isClosed = true;
  state.promptStop?.backoff?.end();
  state.ownedSchedules?.close();
  state.hookState.ending.abort();
  state.deps.hooks?.runner.stopSync?.();
  for (const connection of state.openingConnections) {
    connection.close();
  }
  state.openingConnections.clear();
  state.live?.connection.close();
  state.sessionRecord.removeSync();
}

export { closeAcpSession, drainBeforeClose, forceCloseSession, recoverFailedAction };
