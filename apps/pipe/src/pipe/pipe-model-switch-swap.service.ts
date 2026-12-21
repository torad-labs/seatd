import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { PipeModelSwitch } from "@seatd/protocol/verb-pipe-seat-results";
import { stopAbandonedChild, stopOutgoingChild } from "./pipe-child-stop.service.ts";
import { replacementArgvOf, rollbackArgvOf, withLauncherFlags } from "./pipe-model-launch.policy.ts";
import { awaitAnswer } from "./pipe-model-switch-answer.service.ts";
import {
  abortIfSignalled,
  inSwap,
  isFreshSessionFor,
  nextLaunchOf,
  tellDaemon,
} from "./pipe-model-switch-span.service.ts";
import type {
  AnswerWait,
  PreviousProgram,
  SwapRequest,
  SwitchState,
} from "./pipe-model-switch-swap.types.ts";
import type { ReplacedBy } from "./pipe-open-turn-words.policy.ts";
import type { RelaySink, SwapResult } from "./pipe-relay.types.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild } from "./pipe-run.types.ts";
import { arrivalIn } from "./pipe-scope.service.ts";

/*
 * Child lifecycle mechanics for `pipe-model-switch.service.ts`: stops the outgoing program, preserves
 * stop signals arriving mid-swap (aborting replacement and rollback cleanly), attempts rollback to the
 * previous program on replacement failure or once the replacement does not take the switch, kills any
 * partially-started child on post-spawn error, and ensures `isSwitching` and `spawningChild` always reset cleanly.
 */

/** How the launcher ends when neither a switch's replacement nor the program before it can go on. */
const NEITHER_EXIT = { code: 1, signal: undefined } as const;

interface StartSuccess {
  readonly child: PipeChild;
  readonly input: RelaySink;
  readonly cancelScope: string | undefined;
}

interface StartFailure {
  readonly reason: string;
  readonly exit: ChildExit | undefined;
}

/** A program to start in the seat's place. */
interface ChildStart {
  readonly argv: readonly string[];
  readonly label: string;
  readonly targetSwitch: PipeModelSwitch | undefined;
  /** The conversation the program is begun in place of, at a clear: an ACP translator is told of it. */
  readonly succeeds?: string | undefined;
  cancelScopeOf(argv: readonly string[]): string | undefined;
}

/** `argv` with what an ACP translator is told: which launcher starts it, and at a clear the conversation left. */
function toldArgvOf(state: SwitchState, start: ChildStart): readonly string[] {
  const { wrapper, deps } = state;
  const switches = [...state.switches];
  if (start.targetSwitch !== undefined) {
    switches.push(start.targetSwitch);
  }
  const told = { wrapper, switches, self: deps.self(), launcher: deps.launcher, succeeds: start.succeeds };
  return withLauncherFlags(start.argv, told);
}

async function tryStartChild(
  state: SwitchState,
  options: ChildStart,
): Promise<Result<StartSuccess, StartFailure>> {
  let spawned: PipeChild | undefined;
  try {
    spawned = state.deps.start(toldArgvOf(state, options), {
      cwd: state.deps.cwd,
      env: state.env,
      isRelayed: true,
      isStdoutRelayed: state.isStdoutRelayed,
    });
    state.spawningChild = spawned;
    if (state.pendingSignal !== undefined) {
      spawned.signal(state.pendingSignal);
      const exit = await stopAbandonedChild(state.deps, spawned);
      return errOf({ reason: `aborted by ${state.pendingSignal}`, exit });
    }
    if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
      const arrival = await arrivalIn(state.deps, { child: spawned, scope: state.plan.scope });
      if (arrival.kind === "endedFirst") {
        spawned.abandonOutput?.();
        return errOf({
          reason: `the replacement program for ${options.label} ended before reaching its scope`,
          exit: arrival.exit,
        });
      }
    }
    if (spawned.input === undefined) {
      return errOf({
        reason: "the replacement program has no input to relay",
        exit: await stopAbandonedChild(state.deps, spawned),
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
      exit = await stopAbandonedChild(state.deps, spawned);
    }
    return errOf({ reason: describeError(error), exit });
  } finally {
    state.spawningChild = undefined;
  }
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
    /** How the seat waits for the replacement to take `line`, and goes back should it not. */
    readonly answering?: AnswerWait | undefined;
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
    if (committed.answering === undefined || !awaitAnswer(state, committed.line, committed.answering)) {
      const watch = state.openTurn;
      if (watch !== undefined) {
        watch.onControlLine(committed.line, true);
      }
    }
    committed.onTakenOver?.();
  }
  committed.watch(child);
  await tellDaemon(state, { kind: "replaced", pid: child.pid });
  return { sink: input, isRolledBack: committed.isRolledBack };
}

async function replaceOrRollback(
  state: SwitchState,
  request: SwapRequest,
  previous: PreviousProgram,
): Promise<SwapResult> {
  const { model, nextSwitch, line, cancelScopeOf, watch, freshSessionId } = request;
  state.modes.carry();
  const isFreshSession = freshSessionId !== undefined || (await isFreshSessionFor(state, nextSwitch));
  await abortIfSignalled(state);
  const argv = replacementArgvOf(nextLaunchOf(state, freshSessionId), { model, nextSwitch, isFreshSession });
  let succeeds: string | undefined;
  if (request.cause === "clear") {
    // Read before the swap moves the session on: the conversation the clear leaves.
    succeeds = state.sessionId;
  }
  const launched = await tryStartChild(state, {
    argv,
    label: model,
    targetSwitch: nextSwitch,
    succeeds,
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
      ...(request.cause === "modelChange" && {
        answering: { model, goBack: (): Promise<SwapResult> => goBack(state, request, previous) },
      }),
    });
  }
  state.deps.err(`seatd-pipe: the program for ${model} could not be started: ${launched.error.reason}`);
  return await rollBack(state, request, { previous, failed: launched.error });
}

/**
 * Starts the program the seat ran before again, once its replacement could not be started or refused the switch, or
 * ends the swap. Desktop is told the switch failed unless the replacement `isAnswered` it so itself.
 */
async function rollBack(
  state: SwitchState,
  request: SwapRequest,
  outcome: {
    readonly previous: PreviousProgram;
    readonly failed: StartFailure;
    readonly isAnswered?: boolean;
  },
): Promise<SwapResult> {
  const { model, line, cancelScopeOf, watch } = request;
  const { previous, failed } = outcome;
  await abortIfSignalled(state);
  if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
    await state.deps.releaseScope?.(state.plan.scope, state.env);
  }
  const prevFresh = await isFreshSessionFor(state, previous.previousSwitch);
  const prevArgv = rollbackArgvOf(nextLaunchOf(state), {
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
      ...(outcome.isAnswered !== true && { failedModel: model }),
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

/**
 * Starts the program a switch replaced again, once the replacement refused the line it was started for or ended
 * before it answered; Desktop was told already. When that program cannot start either, the launcher ends as neither.
 */
async function goBack(
  state: SwitchState,
  request: SwapRequest,
  previous: PreviousProgram,
): Promise<SwapResult> {
  return await inSwap(state, async () => {
    await abortIfSignalled(state);
    await tellDaemon(state, { kind: "replacing" });
    await stopOutgoingChild(state.deps, state.current);
    // What the replacement accepted, said or left unanswered counts for the program started again.
    state.modes.carry();
    const reason = `the program for ${request.model} did not take the switch`;
    state.deps.err(`seatd-pipe: ${reason}; starting the program it replaced again`);
    return await rollBack(state, request, {
      previous,
      failed: { reason, exit: NEITHER_EXIT },
      isAnswered: true,
    });
  });
}

/** Executes a model swap with mid-switch stop preservation and automatic rollback on replacement failure. */
async function executeModelSwap(state: SwitchState, request: SwapRequest): Promise<SwapResult> {
  const old = state.current;
  const previousSwitch = state.activeSwitch;
  const previousModel = state.activeModel;
  return await inSwap(state, async () => {
    await abortIfSignalled(state);
    await tellDaemon(state, { kind: "replacing" });
    const oldExit = await stopOutgoingChild(state.deps, old);
    await abortIfSignalled(state);
    if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
      await state.deps.releaseScope?.(state.plan.scope, state.env);
    }
    await abortIfSignalled(state);
    return await replaceOrRollback(state, request, { previousSwitch, previousModel, oldExit });
  });
}

export { executeModelSwap };
