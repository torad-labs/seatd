import { messageOf } from "@seatd/protocol/thrown-error";
import type { PipeReportEvent } from "@seatd/protocol/verb-pipe-seat";
import type { PipeModelSwitch } from "@seatd/protocol/verb-pipe-seat-results";
import { stopOutgoingChild } from "./pipe-child-stop.service.ts";
import { replayedStateKeysOf } from "./pipe-control-replay.policy.ts";
import { EXIT_REPORT_MS, report } from "./pipe-exit-report.service.ts";
import { usesAgyMode, withLauncherFlags } from "./pipe-model-launch.policy.ts";
import { isMoveLine } from "./pipe-model-switch.policy.ts";
import type { ChildStart, SwapRequest, SwitchState } from "./pipe-model-switch-swap.types.ts";
import type { UnstartedEnding } from "./pipe-open-turn-words.policy.ts";
import { boundLaunchOf } from "./pipe-permission-replay.policy.ts";
import type { SwapResult } from "./pipe-relay.types.ts";
import type { PipeChild } from "./pipe-run.types.ts";

/*
 * The span of one program swap under a pipe seat (`pipe-model-switch-swap.service.ts`): while it runs the seat is
 * switching, so the program it stops does not end the session, and the daemon can wait for it; what the daemon is told
 * of it; a stop signal that arrives meanwhile, which ends it; and how the seat ends when a swap leaves it no program.
 */

/** What the running program offers as a pin target, while no swap is under way; none while one is. */
function whileNotSwitching<Value>(state: SwitchState, value: Value): Value | undefined {
  if (state.isSwitching) {
    return undefined;
  }
  return value;
}

/**
 * What the next program is launched from, a replacement and a rollback alike: the first launch without a folder that
 * moved since it was bound (`pipe-permission-replay`), in the mode the record carries (`pipe-mode-record`), on the
 * session it has unless a fresh one is given.
 */
function nextLaunchOf(
  state: SwitchState,
  freshSessionId?: string,
): SwitchState & { readonly permissionMode: string | undefined } {
  return {
    ...state,
    initial: boundLaunchOf(state),
    permissionMode: state.modes.carried(),
    sessionId: freshSessionId ?? state.sessionId,
  };
}

/** `argv` with what an `agy` translator is told: which launcher starts it, and at a clear the conversation left. */
function toldArgvOf(state: SwitchState, start: ChildStart): readonly string[] {
  const { wrapper, deps } = state;
  const switches = [start.targetSwitch].filter((entry) => entry !== undefined);
  const told = { wrapper, switches, self: deps.self(), launcher: deps.launcher, succeeds: start.succeeds };
  return withLauncherFlags(start.argv, told);
}

async function tellDaemon(state: SwitchState, event: PipeReportEvent): Promise<void> {
  if (event.kind === "replacing") {
    state.registration.replacement = (state.registration.replacement ?? 0) + 1;
  }
  const { client, plan, replacement } = state.registration;
  if (client !== undefined && client.failure === undefined) {
    await Promise.race([report(client, plan, event, replacement), state.deps.sleep(EXIT_REPORT_MS)]);
  }
}

/**
 * Begins a replacement no stop signal came before, and tells seatd so, which keeps what it was sent for this program
 * unless a clear ends the conversation.
 */
async function beginReplacing(state: SwitchState, cause: SwapRequest["cause"]): Promise<void> {
  await abortIfSignalled(state);
  await tellDaemon(state, {
    kind: "replacing",
    ...(cause !== "clear" && { keepsConversation: true }),
  });
}

async function abortIfSignalled(state: SwitchState, spawned?: PipeChild): Promise<void> {
  if (state.pendingSignal === undefined) {
    return;
  }
  const signal = state.pendingSignal;
  if (spawned !== undefined) {
    spawned.abandonOutput?.();
    spawned.signal(signal);
    await stopOutgoingChild(state.deps, spawned);
  }
  state.isAbortedBySignal = true;
  state.failedExit = { code: undefined, signal };
  throw new Error(`model switch aborted by ${signal}`);
}

/** Releases the scope a stopped program ran in, for the next one. */
async function releaseStoppedScope(state: SwitchState): Promise<void> {
  if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
    await state.deps.releaseScope?.(state.plan.scope, state.env);
  }
}

/**
 * Waits until the stopped program's answers to the changes a replacement is given again are read, asked while it is
 * still the program the watch follows. The replacement runs meanwhile: only what it is given waits.
 */
function untilReplayable(state: SwitchState): Promise<void> | undefined {
  return state.openTurn?.untilAnswersRead((line) => replayedStateKeysOf(line).length > 0);
}

/**
 * Where the next program is started: the folder Desktop moved the session to, or the one it was launched in. The
 * stopped program's answer to a move is read first, when it owes one.
 */
async function workFolderOf(state: SwitchState): Promise<string> {
  await state.openTurn?.untilAnswersRead(isMoveLine);
  return state.settings.folder() ?? state.deps.cwd;
}

/** Whether a program started for `targetSwitch` begins a conversation of its own: native, on a session never saved. */
async function isFreshSessionFor(
  state: SwitchState,
  targetSwitch: PipeModelSwitch | undefined,
): Promise<boolean> {
  if (targetSwitch !== undefined || state.sessionId === undefined) {
    return false;
  }
  const at = { cwd: await workFolderOf(state), env: state.env };
  return (await state.deps.hasTranscript?.(state.sessionId, at)) === false;
}

/** Runs `swap` as the seat's one swap: switching until it is over, however it ends. */
async function inSwap(state: SwitchState, swap: () => Promise<SwapResult>): Promise<SwapResult> {
  state.isSwitching = true;
  state.failedExit = undefined;
  state.isAbortedBySignal = false;
  const swapDone = Promise.withResolvers<void>();
  state.registration.swapInFlight = swapDone.promise;
  try {
    return await swap();
  } finally {
    state.isSwitching = false;
    state.spawningChild = undefined;
    state.registration.swapInFlight = undefined;
    swapDone.resolve();
  }
}

async function settleFailedSwap(state: SwitchState, line: string, ending: UnstartedEnding): Promise<void> {
  if (state.isAbortedBySignal && state.failedExit !== undefined) {
    state.finished.resolve(state.failedExit);
    return;
  }
  let exit = state.failedExit;
  // This path owns the exit it requests: the child watcher must not finish the session before Desktop
  // is told that the replacement took over but could not receive its input.
  if (exit === undefined) {
    state.isSwitching = true;
    exit = await stopOutgoingChild(state.deps, state.current);
  }
  try {
    await state.openTurn?.endUnstarted(line, ending);
  } catch (error: unknown) {
    state.deps.err(`seatd-pipe: failed to close unstarted turn for ${ending.model}: ${messageOf(error)}`);
  }
  // The candidate can exit cleanly on stdin EOF before SIGTERM reaches it.
  // A failed handoff with no way back is still a launcher failure.
  if (ending.hasNoWayBack === true && exit.code === 0) {
    exit = { code: 1, signal: undefined };
  }
  state.finished.resolve(exit);
}

/** Ends the seat after a swap that failed, as `settleFailedSwap` does, and all the same when that fails too. */
function endFailedSwap(state: SwitchState, line: string, ending: UnstartedEnding): void {
  void settleFailedSwap(state, line, ending).catch((error: unknown) => {
    state.deps.err(
      `seatd-pipe: failed to settle the failed swap to ${ending.model} (${ending.by}): ${messageOf(error)}`,
    );
    state.finished.resolve(state.failedExit ?? { code: 1, signal: undefined });
  });
}

/** Captures the current AGY auth stamp when the seat is running an AGY translator; undefined otherwise. */
function agyAuthStampOf(state: Pick<SwitchState, "deps">, isAgyTranslator: boolean): string | undefined {
  if (!isAgyTranslator) {
    return undefined;
  }
  return state.deps.readAgyAuthStamp?.();
}

/** The scope that cancels a program started as `argv`: a random one for an `agy` translator, none for any other. */
function newCancelScope(
  state: Pick<SwitchState, "deps" | "wrapper">,
  argv: readonly string[],
  switches: readonly PipeModelSwitch[],
): string | undefined {
  if (usesAgyMode(argv.slice(state.wrapper.length), { self: state.deps.self(), switches })) {
    return crypto.randomUUID();
  }
  return undefined;
}

export {
  abortIfSignalled,
  agyAuthStampOf,
  beginReplacing,
  endFailedSwap,
  inSwap,
  isFreshSessionFor,
  newCancelScope,
  nextLaunchOf,
  releaseStoppedScope,
  tellDaemon,
  toldArgvOf,
  untilReplayable,
  whileNotSwitching,
  workFolderOf,
};
