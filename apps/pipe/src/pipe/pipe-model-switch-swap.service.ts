import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { PipeReportEvent } from "@seatd/protocol/verb-pipe-seat";
import type { PipeModelSwitch } from "@seatd/protocol/verb-pipe-seat-results";
import { stopOutgoingChild } from "./pipe-child-stop.service.ts";
import { replacementArgvOf, rollbackArgvOf } from "./pipe-model-launch.policy.ts";
import type { OpeningLines, SwitchState } from "./pipe-model-switch-swap.types.ts";
import type { ReplacedBy } from "./pipe-open-turn-words.policy.ts";
import { EXIT_REPORT_MS, report } from "./pipe-registration.service.ts";
import type { RelaySink, SwapResult } from "./pipe-relay.types.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild } from "./pipe-run.types.ts";
import { arrivalIn } from "./pipe-scope.service.ts";

/*
 * Child lifecycle mechanics for `pipe-model-switch.service.ts`: stops the outgoing program, preserves
 * stop signals arriving mid-swap (aborting replacement and rollback cleanly), attempts rollback to the
 * previous program on replacement failure, kills any partially-started child on post-spawn error, and
 * ensures `isSwitching` and `spawningChild` always reset cleanly.
 */

interface StartSuccess {
  readonly child: PipeChild;
  readonly input: RelaySink;
  readonly cancelScope: string | undefined;
}

interface StartFailure {
  readonly reason: string;
  readonly exit: ChildExit | undefined;
}

async function tellDaemon(state: SwitchState, event: PipeReportEvent): Promise<void> {
  const { client } = state.registration;
  if (client !== undefined && client.failure === undefined) {
    await Promise.race([report(client, state.registration.plan, event), state.deps.sleep(EXIT_REPORT_MS)]);
  }
}

async function abortIfSignalled(state: SwitchState, spawned?: PipeChild): Promise<void> {
  if (state.pendingSignal === undefined) {
    return;
  }
  const signal = state.pendingSignal;
  if (spawned !== undefined) {
    spawned.signal(signal);
    await stopOutgoingChild(state.deps, spawned);
  }
  state.isAbortedBySignal = true;
  state.failedExit = { code: undefined, signal };
  throw new Error(`model switch aborted by ${signal}`);
}

async function stopAbandonedChild(state: SwitchState, child: PipeChild): Promise<ChildExit | undefined> {
  try {
    return await stopOutgoingChild(state.deps, child);
  } catch (error: unknown) {
    state.deps.err(`seatd-pipe: stopping abandoned replacement failed: ${describeError(error)}`);
    return undefined;
  }
}

async function tryStartChild(
  state: SwitchState,
  options: {
    readonly argv: readonly string[];
    readonly label: string;
    readonly targetSwitch: PipeModelSwitch | undefined;
    cancelScopeOf(argv: readonly string[]): string | undefined;
  },
): Promise<Result<StartSuccess, StartFailure>> {
  let spawned: PipeChild | undefined;
  try {
    spawned = state.deps.start(options.argv, {
      cwd: state.deps.cwd,
      env: state.env,
      isRelayed: true,
      isStdoutRelayed: state.isStdoutRelayed,
    });
    state.spawningChild = spawned;
    if (state.pendingSignal !== undefined) {
      spawned.signal(state.pendingSignal);
      const exit = await stopAbandonedChild(state, spawned);
      return errOf({ reason: `aborted by ${state.pendingSignal}`, exit });
    }
    if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
      const arrival = await arrivalIn(state.deps, { child: spawned, scope: state.plan.scope });
      if (arrival.kind === "endedFirst") {
        return errOf({
          reason: `the replacement program for ${options.label} ended before reaching its scope`,
          exit: arrival.exit,
        });
      }
    }
    if (spawned.input === undefined) {
      return errOf({
        reason: "the replacement program has no input to relay",
        exit: await stopAbandonedChild(state, spawned),
      });
    }
    let cancelScope: string | undefined;
    if (options.targetSwitch !== undefined) {
      cancelScope = options.cancelScopeOf(options.argv);
    }
    return ok({ child: spawned, input: spawned.input, cancelScope });
  } catch (error: unknown) {
    let exit: ChildExit | undefined;
    if (spawned !== undefined) {
      exit = await stopAbandonedChild(state, spawned);
    }
    return errOf({ reason: describeError(error), exit });
  } finally {
    state.spawningChild = undefined;
  }
}

async function isFreshSessionFor(
  state: SwitchState,
  targetSwitch: PipeModelSwitch | undefined,
): Promise<boolean> {
  return (
    targetSwitch === undefined &&
    state.sessionId !== undefined &&
    (await state.deps.hasTranscript?.(state.sessionId, state.env)) === false
  );
}

async function commitChild(
  state: SwitchState,
  committed: {
    readonly started: StartSuccess;
    readonly targetSwitch: PipeModelSwitch | undefined;
    readonly model: string | undefined;
    readonly line: string;
    readonly isRolledBack: boolean;
    readonly failedModel?: string;
    readonly replacedBy: ReplacedBy;
    readonly openingLines?: readonly string[] | undefined;
    readonly owed?: readonly string[] | undefined;
    watch(child: PipeChild): void;
    onTakenOver?(): void;
  },
): Promise<SwapResult> {
  await abortIfSignalled(state, committed.started.child);
  const { child, input, cancelScope } = committed.started;
  state.current = child;
  state.childId = crypto.randomUUID();
  state.activeSwitch = committed.targetSwitch;
  state.activeModel = committed.model;
  state.cancelScope = cancelScope;
  state.registration.pid = child.pid;
  state.registration.hasReplaced = true;
  state.isSwitching = false;
  let failedSwitch: { readonly line: string; readonly model: string } | undefined;
  if (committed.isRolledBack && committed.failedModel !== undefined) {
    failedSwitch = { line: committed.line, model: committed.failedModel };
  }
  state.onChildStarted?.(child, {
    isNative: committed.targetSwitch === undefined,
    replacedBy: committed.replacedBy,
    ...(failedSwitch !== undefined && { failedSwitch }),
    ...(committed.openingLines !== undefined && { openingLines: committed.openingLines }),
    ...(committed.owed !== undefined && { owed: committed.owed }),
  });
  if (!committed.isRolledBack) {
    state.openTurn?.onControlLine(committed.line, true);
    committed.onTakenOver?.();
  }
  committed.watch(child);
  await tellDaemon(state, { kind: "replaced", pid: child.pid });
  return { sink: input, isRolledBack: committed.isRolledBack };
}

interface SwapRequest {
  readonly model: string;
  readonly nextSwitch: PipeModelSwitch | undefined;
  readonly line: string;
  /** Why the program is replaced: a model change, or a clear that begins a new conversation on the same model. */
  readonly cause: Exclude<ReplacedBy, "restart">;
  /** A new conversation the replacement begins, resuming none; the rollback, if any, resumes the one left. */
  readonly freshSessionId?: string | undefined;
  readonly openingLines?: OpeningLines | undefined;
  cancelScopeOf(argv: readonly string[]): string | undefined;
  watch(child: PipeChild): void;
  /** The replacement became the program the seat runs: the swap happened, whatever fails after. */
  onTakenOver?(): void;
}

/** The program the seat ran before a swap, and how it ended when stopped. */
interface PreviousProgram {
  readonly previousSwitch: PipeModelSwitch | undefined;
  readonly previousModel: string | undefined;
  readonly oldExit: ChildExit;
}

async function replaceOrRollback(
  state: SwitchState,
  request: SwapRequest,
  previous: PreviousProgram,
): Promise<SwapResult> {
  const { model, nextSwitch, line, cancelScopeOf, watch, freshSessionId } = request;
  state.permissionMode = state.stdoutRelay?.takeModeSaid() ?? state.permissionMode;
  const isFresh = freshSessionId !== undefined || (await isFreshSessionFor(state, nextSwitch));
  await abortIfSignalled(state);
  const argv = replacementArgvOf(
    { ...state, sessionId: freshSessionId ?? state.sessionId },
    { model, nextSwitch, isFreshSession: isFresh },
  );
  const launched = await tryStartChild(state, {
    argv,
    label: model,
    targetSwitch: nextSwitch,
    cancelScopeOf,
  });
  if (launched.ok) {
    return await commitChild(state, {
      started: launched.value,
      targetSwitch: nextSwitch,
      model,
      line,
      isRolledBack: false,
      replacedBy: request.cause,
      openingLines: request.openingLines?.replaced,
      owed: request.openingLines?.owed,
      watch,
      ...(request.onTakenOver !== undefined && { onTakenOver: request.onTakenOver }),
    });
  }
  state.deps.err(`seatd-pipe: the program for ${model} could not be started: ${launched.error.reason}`);
  return await rollBack(state, request, { previous, failed: launched.error });
}

/** Starts the program the seat ran before again, once its replacement could not be started, or ends the swap. */
async function rollBack(
  state: SwitchState,
  request: SwapRequest,
  outcome: { readonly previous: PreviousProgram; readonly failed: StartFailure },
): Promise<SwapResult> {
  const { model, line, cancelScopeOf, watch } = request;
  const { previous, failed } = outcome;
  await abortIfSignalled(state);
  if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
    await state.deps.releaseScope?.(state.plan.scope, state.env);
  }
  const prevFresh = await isFreshSessionFor(state, previous.previousSwitch);
  const prevArgv = rollbackArgvOf(state, {
    model: previous.previousModel,
    previousSwitch: previous.previousSwitch,
    isFreshSession: prevFresh,
  });
  await abortIfSignalled(state);
  const rolledBack = await tryStartChild(state, {
    argv: prevArgv,
    label: previous.previousModel ?? state.initial.plainExecutable,
    targetSwitch: previous.previousSwitch,
    cancelScopeOf,
  });
  if (rolledBack.ok) {
    return await commitChild(state, {
      started: rolledBack.value,
      targetSwitch: previous.previousSwitch,
      model: previous.previousModel,
      line,
      isRolledBack: true,
      failedModel: model,
      replacedBy: "restart",
      openingLines: request.openingLines?.rolledBack,
      watch,
    });
  }
  state.deps.err(`seatd-pipe: rollback to previous program failed: ${rolledBack.error.reason}`);
  await abortIfSignalled(state);
  state.failedExit = failed.exit ?? previous.oldExit;
  throw new Error(failed.reason);
}

/** Executes a model swap with mid-switch stop preservation and automatic rollback on replacement failure. */
async function executeModelSwap(state: SwitchState, request: SwapRequest): Promise<SwapResult> {
  const old = state.current;
  const previousSwitch = state.activeSwitch;
  const previousModel = state.activeModel;
  state.isSwitching = true;
  state.failedExit = undefined;
  state.isAbortedBySignal = false;
  const swapDone = Promise.withResolvers<void>();
  state.registration.swapInFlight = swapDone.promise;
  try {
    await abortIfSignalled(state);
    await tellDaemon(state, { kind: "replacing" });
    const oldExit = await stopOutgoingChild(state.deps, old);
    await abortIfSignalled(state);
    if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
      await state.deps.releaseScope?.(state.plan.scope, state.env);
    }
    await abortIfSignalled(state);
    return await replaceOrRollback(state, request, { previousSwitch, previousModel, oldExit });
  } finally {
    state.isSwitching = false;
    state.spawningChild = undefined;
    state.registration.swapInFlight = undefined;
    swapDone.resolve();
  }
}

export type { SwapRequest };
export { executeModelSwap };
