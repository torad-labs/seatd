import type { PipeModelSwitch, switchForModel } from "@seatd/pipe-plan/model-switch";
import { modelSwitchesOf, type PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import {
  type AcceptedSettings,
  createAcceptedSettings,
  launchSettings,
} from "./pipe-accepted-settings.service.ts";
import { watchChild } from "./pipe-child-watch.service.ts";
import { PERMISSIONS_KEY, replayedStateKeysOf } from "./pipe-control-replay.policy.ts";
import { isStopLine } from "./pipe-held-stop.policy.ts";
import { fixedChildController } from "./pipe-intercept-only.service.ts";
import { createModeWatch, launchModes, type ModeWatch } from "./pipe-mode-watch.service.ts";
import { wrapperOf } from "./pipe-model-launch.policy.ts";
import {
  CONTROL_PREFIXES,
  type InitialProgram,
  initialActiveSwitchOf,
  isInitializeControlLine,
  launchedProgramOf,
  modelOfControlLine,
  sessionIdOf,
} from "./pipe-model-switch.policy.ts";
import {
  decideAnswered,
  finishUnlessUnanswered,
  forgetAnswer,
  goBackOnWriteFailure,
  settleHeldUnwritten,
  untilAnswered,
} from "./pipe-model-switch-answer.service.ts";
import { decideAgyAuthRefresh } from "./pipe-model-switch-auth.service.ts";
import { type ClearEnding, type ClearHooks, decideTypedClear } from "./pipe-model-switch-clear.service.ts";
import {
  agyAuthStampOf,
  endFailedSwap,
  newCancelScope,
  whileNotSwitching,
} from "./pipe-model-switch-span.service.ts";
import { executeModelSwap } from "./pipe-model-switch-swap.service.ts";
import type {
  ChildStartedOptions,
  SwitchOpenTurn,
  SwitchState,
  SwitchWork,
} from "./pipe-model-switch-swap.types.ts";
import { stopHeldMessages } from "./pipe-model-switch-wait.service.ts";
import type { ControlDecision, RelayOptions, SwapResult } from "./pipe-relay.types.ts";
import { prepareReplayLine, rememberAddedFolder, rememberFolders } from "./pipe-replay-line.service.ts";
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
import { heldChangeWords, leaveUnanswered, lookAgain } from "./pipe-switch-consent.service.ts";
import { routeModel } from "./pipe-switch-routes.service.ts";

// A model change can replace the child, but keeps the Desktop session, scope, and seat.
interface ControllerInput {
  refreshSwitches?(): Promise<readonly PipeModelSwitch[] | undefined>;
  mapRouteOf?(model: string): Promise<PipeModelSwitch | undefined>;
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
  readonly work?: SwitchWork | undefined;
  /** The seat's one permission-mode watch, where the launcher keeps one; its own otherwise. */
  readonly modes?: ModeWatch | undefined;
  /** The seat's one record of the model and effort accepted, where the launcher keeps one; its own otherwise. */
  readonly settings?: AcceptedSettings | undefined;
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
  if (state.pendingSignal !== undefined) {
    state.isAbortedBySignal = true;
    state.failedExit = { code: undefined, signal: state.pendingSignal };
    throw new Error(`model switch aborted by ${state.pendingSignal}`);
  }
  if (nextSwitch === undefined && state.sessionId === undefined && !state.isStartedOnTranslator) {
    sayNoSession(state, model);
    state.openTurn?.onControlLine(asked.line, true);
    state.settings.noteAsked(asked.line);
    return undefined;
  }
  return await executeModelSwap(state, {
    model,
    nextSwitch,
    line: asked.line,
    cause: "modelChange",
    watch: (child: PipeChild): void => watchChild(state, child),
    onTakenOver: asked.onTakenOver,
  });
}

function decideControl(state: SwitchState, line: string): ControlDecision | Promise<() => ControlDecision> {
  if (state.onInterceptControl?.(line) === true) {
    state.openTurn?.onControlLine(line, false);
    return "consume";
  }
  const model = modelOfControlLine(line);
  if (model === undefined) {
    const isAskedAgain = state.openTurn?.isAsked(line) === true;
    state.openTurn?.onControlLine(line, true);
    state.modes.noteAsked(line, isAskedAgain);
    state.settings.noteAsked(line);
    if (isStopLine(line)) {
      leaveUnanswered(state);
    }
    return stopHeldMessages(state, line) ?? "pass";
  }
  return routeModel(state, line, model, switchDecision);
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
      performSwap(state, model, nextSwitch, { line, onTakenOver }).finally(() =>
        finishUnlessUnanswered(state, line),
      ),
    untilAnswered: () => untilAnswered(state, line),
    onFailed: (): void => {
      forgetAnswer(state, line);
      endFailedSwap(state, line, { model, by: "modelChange", hasTakenOver });
    },
  };
}

function relayOptionsOf(state: SwitchState): RelayOptions {
  return {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: (line: string): ControlDecision | Promise<() => ControlDecision> =>
      decideAnswered(state, line) ?? decideControl(state, line),
    isInitLine: isInitializeControlLine,
    replayStateKeysOf: (line: string): readonly string[] => {
      if (state.openTurn === undefined && state.activeSwitch !== undefined) {
        return replayedStateKeysOf(line, { home: state.deps.env.HOME });
      }
      return replayedStateKeysOf(line);
    },
    prepareReplayLine: (line: string): string | undefined => prepareReplayLine(state, line),
    onRemembered: (key: string, line: string): void => {
      if (key === PERMISSIONS_KEY) {
        rememberFolders(state, line);
      }
      rememberAddedFolder(state, line);
    },
    afterAcceptance: () => state.openTurn?.onAccepted,
    onUserLine: (text: string) => state.openTurn?.onUserLine(text, state.activeSwitch !== undefined),
    decideUserLine: (line: string): ControlDecision => {
      const clear = decideTypedClear(state, line, clearHooksOf(state));
      if (clear !== "pass") {
        return clear;
      }
      return decideAgyAuthRefresh(state, line, {
        watch: (child: PipeChild): void => watchChild(state, child),
      });
    },
    onHeldUnwritten: (line: string, isTerminal: boolean): void =>
      settleHeldUnwritten(state, line, isTerminal),
    onWriteFailed: (): boolean => goBackOnWriteFailure(state),
    whyUserLinesWait: (): string | undefined => state.waitingSwap?.reason,
  };
}

function clearHooksOf(state: SwitchState): ClearHooks {
  return {
    watch: (child: PipeChild): void => watchChild(state, child),
    settleFailed: (clearLine: string, ending: ClearEnding): void =>
      endFailedSwap(state, clearLine, { ...ending, by: "clear" }),
  };
}

function initialOf(input: ControllerInput, switches: readonly PipeModelSwitch[]): InitialProgram {
  const launched = launchedProgramOf(switches, input);
  return { ...launched, plainArgs: [...launched.plainArgs, ...(input.extraSuffix ?? [])] };
}

function createModelSwitchController(input: ControllerInput): ModelSwitchController {
  const { deps, plan, executable, args, firstChild } = input;
  const wrapper = wrapperOf(plan, executable, args);
  const switches = modelSwitchesOf(plan);
  const cancelScope = newCancelScope({ deps, wrapper }, input.firstChildArgv, switches);
  const childId = crypto.randomUUID();
  if (switches.length === 0 && input.refreshSwitches === undefined) {
    return fixedChildController(input, { childId, cancelScope });
  }
  const initial = initialOf(input, switches);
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
    settings:
      input.settings ??
      createAcceptedSettings(launchSettings(initial.plainArgs), { onAccepted: input.openTurn?.onAccepted }),
    cancelScope,
    agyAuthStamp: agyAuthStampOf({ deps }, initialSwitch !== undefined && cancelScope !== undefined),
    childId,
    sessionId: sessionIdOf(initial.plainArgs),
    modes: input.modes ?? createModeWatch(launchModes(initial.plainArgs, input.extraSuffix ?? [])),
    addedPlaces: new Map(),
    firstLaunchSuffix: input.extraSuffix ?? [],
    isNoSessionSaid: false,
    failedExit: undefined,
    passedOver: new Set(),
  };
  input.work?.onChanged((): void => lookAgain(state));
  watchChild(state, firstChild);
  return controllerOf(state);
}

function controllerOf(state: SwitchState): ModelSwitchController {
  return {
    relayOptions: relayOptionsOf(state),
    exited: state.finished.promise,
    pid: () => state.current.pid,
    childId: (): string | undefined => whileNotSwitching(state, state.childId),
    cancelScope: (): string | undefined => whileNotSwitching(state, state.cancelScope),
    replacement: (): number => state.registration.replacement ?? 0,
    signal: (signal: string): void => {
      state.pendingSignal = signal;
      state.spawningChild?.signal(signal);
      state.current.signal(signal);
    },
    allowSwaps: (): void => state.swapsAllowed.resolve(),
    heldChange: (): string | undefined => pendingChange(state),
  };
}

/** Desktop can persist the picker while the previous program still owns the conversation. */
function pendingChange(state: SwitchState): string | undefined {
  const work = heldChangeWords(state);
  if (work !== undefined) {
    return work;
  }
  const { unanswered, waitingSwap, isSwitching } = state;
  if (unanswered === undefined) {
    // A clear also waits for a swap, but never for a model confirmation.
    if (waitingSwap === undefined || modelOfControlLine(waitingSwap.line) === undefined) {
      return undefined;
    }
    if (!isSwitching) {
      return "the previous program is finishing its accepted messages";
    }
  }
  return "the new program has yet to confirm the switch";
}

export { createModelSwitchController };
