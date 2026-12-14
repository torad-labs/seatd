import { switchForModel } from "@seatd/pipe-plan/model-switch";
import { modelSwitchesOf, type PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { stopOutgoingChild } from "./pipe-child-stop.service.ts";
import { replayedControlSubtypeOf, withSyntheticRequestId } from "./pipe-control-replay.policy.ts";
import { fixedChildController } from "./pipe-intercept-only.service.ts";
import { usesAcpMode, wrapperOf } from "./pipe-model-launch.policy.ts";
import {
  CONTROL_PREFIXES,
  type InitialProgram,
  initialActiveSwitchOf,
  initialProgramOf,
  isInitializeControlLine,
  modelOfArgs,
  modelOfControlLine,
  permissionModeOfControlLine,
  sessionIdOf,
} from "./pipe-model-switch.policy.ts";
import {
  type ClearEnding,
  type ClearHooks,
  decideTypedClear,
  payOnInitialize,
} from "./pipe-model-switch-clear.service.ts";
import { executeModelSwap } from "./pipe-model-switch-swap.service.ts";
import type { ChildStartedOptions, SwitchOpenTurn, SwitchState } from "./pipe-model-switch-swap.types.ts";
import { afterQueuedTurns, behindSwap, finishSwapWait } from "./pipe-model-switch-wait.service.ts";
import { type UnstartedEnding, USER_LINE_PREFIX } from "./pipe-open-turn.service.ts";
import type { ControlDecision, RelayOptions, SwapResult } from "./pipe-relay.types.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type {
  ChildExit,
  ModelSwitchController,
  ModelSwitchDeps,
  PipeChild,
  Registration,
} from "./pipe-run.types.ts";
import { seatEnvOf } from "./pipe-seat-env.policy.ts";
import { prepareSwap } from "./pipe-session-learn.service.ts";
import type { SwitchStdoutRelay } from "./pipe-stdout-relay.service.ts";

// A model change can replace the child, but keeps the Desktop session, scope, and seat (doc 32 section 2.1).
const SYNTHETIC_REPLAY_PREFIX = "seatd-pipe-replay-";

interface ControllerInput {
  readonly deps: ModelSwitchDeps;
  readonly plan: PipeSpawnResult;
  readonly executable: string;
  readonly args: readonly string[];
  readonly extraSuffix?: readonly string[] | undefined;
  readonly registration: Registration;
  readonly firstChild: PipeChild;
  readonly firstChildArgv: readonly string[];
  readonly isStdoutRelayed?: boolean;
  onTerminal?(): void;
  onChildStarted?(child: PipeChild, options?: ChildStartedOptions): void;
  onInterceptControl?(line: string): boolean;
  readonly openTurn?: SwitchOpenTurn | undefined;
  readonly stdoutRelay?: SwitchStdoutRelay | undefined;
}

function newCancelScope(
  state: Pick<SwitchState, "deps" | "switches" | "wrapper">,
  argv: readonly string[],
): string | undefined {
  if (usesAcpMode(argv.slice(state.wrapper.length), { self: state.deps.self(), switches: state.switches })) {
    return crypto.randomUUID();
  }
  return undefined;
}

function watchChild(state: SwitchState, child: PipeChild): void {
  void child.exited.then(
    (exit) => {
      if (child === state.current && !state.isSwitching) {
        state.onTerminal?.();
        state.finished.resolve(exit);
      }
    },
    (error: unknown) => {
      state.deps.err(`seatd-pipe: child exit watch failed: ${describeError(error)}`);
      if (child === state.current && !state.isSwitching) {
        state.onTerminal?.();
        state.finished.reject(error);
      }
    },
  );
}

function sayNoSession(state: SwitchState, model: string): void {
  if (!state.isNoSessionSaid) {
    state.isNoSessionSaid = true;
    state.deps.err(
      `seatd-pipe: the switch to ${model} was left to the running program: no session id was found in argv or the session record`,
    );
  }
}

async function performSwap(
  state: SwitchState,
  model: string,
  nextSwitch: ReturnType<typeof switchForModel>,
  asked: { readonly line: string; onTakenOver(): void },
): Promise<SwapResult> {
  const { line, onTakenOver } = asked;
  if (state.pendingSignal !== undefined) {
    state.isAbortedBySignal = true;
    state.failedExit = { code: undefined, signal: state.pendingSignal };
    throw new Error(`model switch aborted by ${state.pendingSignal}`);
  }
  if (nextSwitch === undefined && state.sessionId === undefined && !state.isStartedOnTranslator) {
    sayNoSession(state, model);
    state.activeModel = model;
    state.openTurn?.onControlLine(line, true);
    return undefined;
  }
  return await executeModelSwap(state, {
    model,
    nextSwitch,
    line,
    cause: "modelChange",
    cancelScopeOf: (argv: readonly string[]): string | undefined => newCancelScope(state, argv),
    watch: (child: PipeChild): void => watchChild(state, child),
    onTakenOver,
  });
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
    state.deps.err(`seatd-pipe: failed to close unstarted turn for ${ending.model}: ${describeError(error)}`);
  }
  state.finished.resolve(exit);
}

function decideControl(state: SwitchState, line: string): ControlDecision {
  // The program changes its mode itself too, and says so: the last word, Desktop's or the program's, is the mode.
  const said = state.stdoutRelay?.takeModeSaid();
  state.permissionMode = permissionModeOfControlLine(line) ?? said ?? state.permissionMode;
  if (state.onInterceptControl?.(line) === true) {
    state.openTurn?.onControlLine(line, false);
    return "consume";
  }
  const model = modelOfControlLine(line);
  if (model === undefined) {
    state.openTurn?.onControlLine(line, true);
    return "pass";
  }
  const waiting = behindSwap(state, line);
  if (waiting !== undefined) {
    return waiting;
  }
  const nextSwitch = switchForModel(state.switches, model);
  if (nextSwitch?.prefix === state.activeSwitch?.prefix) {
    state.activeModel = model;
    state.openTurn?.onControlLine(line, true);
    return "pass";
  }
  return afterQueuedTurns(state, line) ?? switchDecision(state, line, model, nextSwitch);
}

function switchDecision(
  state: SwitchState,
  line: string,
  model: string,
  nextSwitch: ReturnType<typeof switchForModel>,
): ControlDecision {
  // The replacement took over once it is committed, even if what follows fails: the model was changed.
  let hasTakenOver = false;
  const onTakenOver = (): void => {
    hasTakenOver = true;
  };
  return {
    prepare: () => prepareSwap(state),
    swap: () =>
      performSwap(state, model, nextSwitch, { line, onTakenOver }).finally(() => finishSwapWait(state, line)),
    onFailed: (): void => {
      void settleFailedSwap(state, line, { model, by: "modelChange", hasTakenOver }).catch(
        (error: unknown) => {
          state.deps.err(`seatd-pipe: failed to settle failed swap for ${model}: ${describeError(error)}`);
          state.finished.resolve(state.failedExit ?? { code: 1, signal: undefined });
        },
      );
    },
  };
}

function prepareReplayLine(state: SwitchState, line: string): string {
  const syntheticId = `${SYNTHETIC_REPLAY_PREFIX}${crypto.randomUUID()}`;
  const rewritten = withSyntheticRequestId(line, syntheticId);
  if (rewritten === undefined) {
    return line;
  }
  state.stdoutRelay?.absorbResponse(syntheticId, payOnInitialize(state, line));
  return rewritten;
}

function relayOptionsOf(state: SwitchState): RelayOptions {
  return {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: (line: string): ControlDecision => decideControl(state, line),
    onError: state.deps.err,
    isInitLine: isInitializeControlLine,
    replayStateKeyOf: (line: string) => replayedControlSubtypeOf(line, state.activeSwitch !== undefined),
    prepareReplayLine: (line: string): string => prepareReplayLine(state, line),
    userPrefix: USER_LINE_PREFIX,
    onUserLine: (text?: string) => state.openTurn?.onUserLine(text, state.activeSwitch !== undefined),
    decideUserLine: (line: string): ControlDecision => decideTypedClear(state, line, clearHooksOf(state)),
    onHeldUnwritten: (line: string, isTerminal: boolean): void => {
      finishSwapWait(state, line);
      state.openTurn?.onHeldUnwritten(line, isTerminal);
    },
    whyUserLinesWait: (): string | undefined => state.waitingSwap?.reason,
  };
}

function clearHooksOf(state: SwitchState): ClearHooks {
  return {
    cancelScopeOf: (argv: readonly string[]): string | undefined => newCancelScope(state, argv),
    watch: (child: PipeChild): void => watchChild(state, child),
    settleFailed: (clearLine: string, ending: ClearEnding): void => {
      void settleFailedSwap(state, clearLine, { ...ending, by: "clear" }).catch((error: unknown) => {
        state.deps.err(
          `seatd-pipe: failed to settle failed clear on ${ending.model}: ${describeError(error)}`,
        );
        state.finished.resolve(state.failedExit ?? { code: 1, signal: undefined });
      });
    },
  };
}

function createModelSwitchController(input: ControllerInput): ModelSwitchController {
  const { deps, plan, executable, args, firstChild } = input;
  const wrapper = wrapperOf(plan, executable, args);
  const switches = modelSwitchesOf(plan);
  const cancelScope = newCancelScope({ deps, switches, wrapper }, input.firstChildArgv);
  const [firstSwitch] = switches;
  const childId = crypto.randomUUID();
  if (firstSwitch === undefined) {
    return fixedChildController(input, { childId, cancelScope });
  }
  const parsed = initialProgramOf({ executable, args, standInFlag: firstSwitch.standInFlag });
  const initial: InitialProgram = {
    ...parsed,
    plainArgs: [...parsed.plainArgs, ...(input.extraSuffix ?? [])],
  };
  const initialSwitch = initialActiveSwitchOf(switches, initial);
  const state: SwitchState = {
    ...input,
    wrapper,
    env: seatEnvOf(deps.env, plan),
    initial,
    switches,
    isStdoutRelayed: input.isStdoutRelayed === true,
    isStartedOnTranslator: initialSwitch !== undefined,
    finished: Promise.withResolvers<ChildExit>(),
    swapsAllowed: Promise.withResolvers<void>(),
    current: firstChild,
    spawningChild: undefined,
    isSwitching: false,
    pendingSignal: undefined,
    isAbortedBySignal: false,
    activeSwitch: initialSwitch,
    activeModel: modelOfArgs(initial.plainArgs),
    cancelScope,
    childId,
    sessionId: sessionIdOf(initial.plainArgs),
    permissionMode: undefined,
    firstLaunchSuffix: input.extraSuffix ?? [],
    isNoSessionSaid: false,
    failedExit: undefined,
  };
  watchChild(state, firstChild);
  return {
    relayOptions: relayOptionsOf(state),
    exited: state.finished.promise,
    pid: () => state.current.pid,
    childId: (): string => state.childId,
    cancelScope: (): string | undefined => state.cancelScope,
    signal: (signal: string): void => {
      state.pendingSignal = signal;
      state.spawningChild?.signal(signal);
      state.current.signal(signal);
    },
    allowSwaps: (): void => state.swapsAllowed.resolve(),
  };
}

export { createModelSwitchController };
