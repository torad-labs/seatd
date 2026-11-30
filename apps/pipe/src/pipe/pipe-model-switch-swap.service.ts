import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { PipeReportEvent } from "@seatd/protocol/verb-pipe-seat";
import type { PipeModelSwitch, PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { stopOutgoingChild } from "./pipe-child-stop.service.ts";
import { replacementArgvOf, rollbackArgvOf } from "./pipe-model-launch.policy.ts";
import type { InitialProgram } from "./pipe-model-switch.policy.ts";
import type { AttachChildOptions, OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { EXIT_REPORT_MS, report } from "./pipe-registration.service.ts";
import type { RelaySink, SwapResult } from "./pipe-relay.types.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { ChildExit, ModelSwitchDeps, PipeChild, Registration } from "./pipe-run.types.ts";
import { arrivalIn } from "./pipe-scope.service.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Child lifecycle mechanics for `pipe-model-switch.service.ts`: stops the outgoing program, preserves
 * stop signals arriving mid-swap (aborting replacement and rollback cleanly), attempts rollback to the
 * previous program on replacement failure, kills any partially-started child on post-spawn error, and
 * ensures `isSwitching` and `spawningChild` always reset cleanly.
 */

interface ChildStartedOptions extends AttachChildOptions {
  readonly isNative: boolean;
}

interface SwitchState {
  readonly deps: ModelSwitchDeps;
  readonly plan: PipeSpawnResult;
  readonly registration: Registration;
  readonly onChildStarted?: ((child: PipeChild, options?: ChildStartedOptions) => void) | undefined;
  readonly onInterceptControl?: ((line: string) => boolean) | undefined;
  readonly openTurn?: Pick<OpenTurnWatch, "onControlLine" | "onUserLine" | "endUnstarted"> | undefined;
  readonly stdoutRelay?: Pick<StdoutRelay, "sessionId" | "takeModeSaid" | "absorbResponse"> | undefined;
  readonly wrapper: readonly string[];
  readonly env: Record<string, string>;
  readonly initial: InitialProgram;
  readonly switches: readonly PipeModelSwitch[];
  readonly isStdoutRelayed: boolean;
  readonly isStartedOnTranslator: boolean;
  readonly finished: PromiseWithResolvers<ChildExit>;
  readonly swapsAllowed: PromiseWithResolvers<void>;
  current: PipeChild;
  spawningChild: PipeChild | undefined;
  isSwitching: boolean;
  pendingSignal: string | undefined;
  isAbortedBySignal: boolean;
  activeSwitch: PipeModelSwitch | undefined;
  activeModel: string | undefined;
  childId: string;
  cancelScope: string | undefined;
  sessionId: string | undefined;
  permissionMode: string | undefined;
  readonly firstLaunchSuffix: readonly string[];
  isNoSessionSaid: boolean;
  failedExit: ChildExit | undefined;
}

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
    watch(child: PipeChild): void;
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
    ...(failedSwitch !== undefined && { failedSwitch }),
  });
  if (!committed.isRolledBack) {
    state.openTurn?.onControlLine(committed.line, true);
  }
  committed.watch(child);
  await tellDaemon(state, { kind: "replaced", pid: child.pid });
  return { sink: input, isRolledBack: committed.isRolledBack };
}

interface SwapRequest {
  readonly model: string;
  readonly nextSwitch: PipeModelSwitch | undefined;
  readonly line: string;
  cancelScopeOf(argv: readonly string[]): string | undefined;
  watch(child: PipeChild): void;
}

async function replaceOrRollback(
  state: SwitchState,
  request: SwapRequest,
  previous: {
    readonly previousSwitch: PipeModelSwitch | undefined;
    readonly previousModel: string | undefined;
    readonly oldExit: ChildExit;
  },
): Promise<SwapResult> {
  const { model, nextSwitch, line, cancelScopeOf, watch } = request;
  state.permissionMode = state.stdoutRelay?.takeModeSaid() ?? state.permissionMode;
  const isFresh = await isFreshSessionFor(state, nextSwitch);
  await abortIfSignalled(state);
  const argv = replacementArgvOf(state, { model, nextSwitch, isFreshSession: isFresh });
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
      watch,
    });
  }
  state.deps.err(`seatd-pipe: the program for ${model} could not be started: ${launched.error.reason}`);
  const primaryExit = launched.error.exit ?? previous.oldExit;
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
      watch,
    });
  }
  state.deps.err(`seatd-pipe: rollback to previous program failed: ${rolledBack.error.reason}`);
  await abortIfSignalled(state);
  state.failedExit = primaryExit;
  throw new Error(launched.error.reason);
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

export type { ChildStartedOptions, SwitchState };
export { executeModelSwap };
