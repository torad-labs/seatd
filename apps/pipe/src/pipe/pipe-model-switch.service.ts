import { switchForModel } from "@seatd/pipe-plan/model-switch";
import type { PipeReportEvent } from "@seatd/protocol/verb-pipe-seat";
import {
  modelSwitchesOf,
  type PipeModelSwitch,
  type PipeSpawnResult,
} from "@seatd/protocol/verb-pipe-seat-results";
import { stopOutgoingChild } from "./pipe-child-stop.service.ts";
import { fixedChildController } from "./pipe-intercept-only.service.ts";
import { replacementArgvOf, usesAcpMode, wrapperOf } from "./pipe-model-launch.policy.ts";
import {
  CONTROL_PREFIXES,
  type InitialProgram,
  initialActiveSwitchOf,
  initialProgramOf,
  isInitializeControlLine,
  modelOfControlLine,
  permissionModeOfControlLine,
  sessionIdOf,
} from "./pipe-model-switch.policy.ts";
import { type OpenTurnWatch, USER_LINE_PREFIX } from "./pipe-open-turn.service.ts";
import { EXIT_REPORT_MS, report } from "./pipe-registration.service.ts";
import type { ControlDecision, RelayOptions, RelaySink } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type {
  ChildExit,
  ModelSwitchController,
  ModelSwitchDeps,
  PipeChild,
  Registration,
} from "./pipe-run.types.ts";
import { arrivalIn } from "./pipe-scope.service.ts";
import { seatEnvOf } from "./pipe-seat-env.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

// A model change can replace the child, but keeps the Desktop session, scope, and seat (doc 32 section 2.1).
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
  onChildStarted?(child: PipeChild): void;
  onInterceptControl?(line: string): boolean;
  readonly openTurn?: Pick<OpenTurnWatch, "onControlLine" | "onUserLine" | "endUnstarted"> | undefined;
  readonly stdoutRelay?: Pick<StdoutRelay, "sessionId" | "takeModeSaid"> | undefined;
}

interface SwitchState {
  readonly deps: ModelSwitchDeps;
  readonly plan: PipeSpawnResult;
  readonly wrapper: readonly string[];
  readonly env: Record<string, string>;
  readonly initial: InitialProgram;
  readonly switches: readonly PipeModelSwitch[];
  readonly registration: Registration;
  readonly isStdoutRelayed: boolean;
  readonly isStartedOnTranslator: boolean;
  readonly onChildStarted: ((child: PipeChild) => void) | undefined;
  readonly onInterceptControl: ((line: string) => boolean) | undefined;
  readonly openTurn: ControllerInput["openTurn"];
  readonly stdoutRelay: ControllerInput["stdoutRelay"];
  readonly finished: PromiseWithResolvers<ChildExit>;
  readonly swapsAllowed: PromiseWithResolvers<void>;
  current: PipeChild;
  isSwitching: boolean;
  activeSwitch: PipeModelSwitch | undefined;
  childId: string;
  cancelScope: string | undefined;
  sessionId: string | undefined;
  /** The mode the session is in, by Desktop's last word or the program's own, which a replacement starts in. */
  permissionMode: string | undefined;
  readonly firstLaunchSuffix: readonly string[];
  isNoSessionSaid: boolean;
  failedExit: ChildExit | undefined;
}

/** Only the explicitly selected ACP command speaks UUID-scoped inbox cancellation. Mint per child, not per seat. */
function newCancelScope(
  launch: Pick<SwitchState, "deps" | "switches" | "wrapper">,
  argv: readonly string[],
): string | undefined {
  const { deps, switches, wrapper } = launch;
  if (usesAcpMode(argv.slice(wrapper.length), { self: deps.self(), switches })) {
    return crypto.randomUUID();
  }
  return undefined;
}

async function tellDaemon(state: SwitchState, event: PipeReportEvent): Promise<void> {
  const { client } = state.registration;
  if (client === undefined || client.failure !== undefined) {
    return;
  }
  await Promise.race([report(client, state.registration.plan, event), state.deps.sleep(EXIT_REPORT_MS)]);
}

function watchChild(state: SwitchState, child: PipeChild): void {
  void child.exited.then((exit) => {
    if (child === state.current && !state.isSwitching) {
      state.finished.resolve(exit);
    }
  });
}

function sayNoSession(state: SwitchState, model: string): void {
  if (state.isNoSessionSaid) {
    return;
  }
  state.isNoSessionSaid = true;
  state.deps.err(
    `seatd-pipe: the switch to ${model} was left to the running program: no session id was found in argv or the session record`,
  );
}

async function startReplacement(
  state: SwitchState,
  model: string,
  nextSwitch: PipeModelSwitch | undefined,
  oldExit: ChildExit,
): Promise<{ readonly child: PipeChild; readonly cancelScope: string | undefined }> {
  try {
    const isFresh =
      nextSwitch === undefined &&
      state.sessionId !== undefined &&
      state.deps.hasTranscript !== undefined &&
      (await state.deps.hasTranscript(state.sessionId, state.env)) === false;
    // The stopped program may have changed its mode after the switch was decided: its last word still counts.
    state.permissionMode = state.stdoutRelay?.takeModeSaid() ?? state.permissionMode;
    const argv = replacementArgvOf(state, { model, nextSwitch, isFreshSession: isFresh });
    const next = state.deps.start(argv, {
      cwd: state.deps.cwd,
      env: state.env,
      isRelayed: true,
      isStdoutRelayed: state.isStdoutRelayed,
    });
    if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
      const arrival = await arrivalIn(state.deps, { child: next, scope: state.plan.scope });
      if (arrival.kind === "endedFirst") {
        state.failedExit = arrival.exit;
        throw new Error(`the replacement program for ${model} ended before reaching its scope`);
      }
    }
    let cancelScope: string | undefined;
    if (nextSwitch !== undefined) {
      cancelScope = newCancelScope(state, argv);
    }
    return { child: next, cancelScope };
  } catch (error) {
    state.isSwitching = false;
    state.failedExit ??= oldExit;
    state.deps.err(`seatd-pipe: the program for ${model} could not be started: ${String(error)}`);
    throw error;
  }
}

async function performSwap(
  state: SwitchState,
  model: string,
  nextSwitch: PipeModelSwitch | undefined,
  line: string,
): Promise<RelaySink | undefined> {
  await state.swapsAllowed.promise;
  const old = state.current;
  state.sessionId ??= (await state.deps.sessionIdOfPid(old.pid)) ?? state.stdoutRelay?.sessionId();
  if (nextSwitch === undefined && state.sessionId === undefined && !state.isStartedOnTranslator) {
    sayNoSession(state, model);
    state.openTurn?.onControlLine(line, true);
    return undefined;
  }
  state.isSwitching = true;
  const swapDone = Promise.withResolvers<void>();
  state.registration.swapInFlight = swapDone.promise;
  try {
    await tellDaemon(state, { kind: "replacing" });
    const oldExit = await stopOutgoingChild(state.deps, old);
    if (state.wrapper.length > 0 && state.plan.scope !== undefined) {
      await state.deps.releaseScope?.(state.plan.scope, state.env);
    }
    const { child: next, cancelScope } = await startReplacement(state, model, nextSwitch, oldExit);
    state.current = next;
    state.childId = crypto.randomUUID();
    state.activeSwitch = nextSwitch;
    state.cancelScope = cancelScope;
    state.registration.pid = next.pid;
    state.registration.hasReplaced = true;
    state.isSwitching = false;
    state.onChildStarted?.(next);
    state.openTurn?.onControlLine(line, true);
    watchChild(state, next);
    await tellDaemon(state, { kind: "replaced", pid: next.pid });
    if (next.input === undefined) {
      throw new Error("the replacement program has no input to relay");
    }
    return next.input;
  } finally {
    state.registration.swapInFlight = undefined;
    swapDone.resolve();
  }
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
  const nextSwitch = switchForModel(state.switches, model);
  if (model === undefined || nextSwitch?.prefix === state.activeSwitch?.prefix) {
    state.openTurn?.onControlLine(line, true);
    return "pass";
  }
  return {
    swap: () => performSwap(state, model, nextSwitch, line),
    onFailed: (): void => {
      const exit = state.failedExit;
      if (exit !== undefined) {
        const told = Promise.resolve(state.openTurn?.endUnstarted(line, model)).catch((error: unknown) => {
          state.deps.err(`seatd-pipe: failed to close unstarted turn for ${model}: ${describeError(error)}`);
        });
        void told.then(() => state.finished.resolve(exit));
      }
    },
  };
}

function relayOptionsOf(state: SwitchState): RelayOptions {
  return {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: (line: string): ControlDecision => decideControl(state, line),
    onError: state.deps.err,
    isInitLine: isInitializeControlLine,
    userPrefix: USER_LINE_PREFIX,
    onUserLine: (): void => state.openTurn?.onUserLine(),
  };
}

function createModelSwitchController(input: ControllerInput): ModelSwitchController {
  const { deps, plan, executable, args, registration, firstChild } = input;
  const wrapper = wrapperOf(plan, executable, args);
  const switches = modelSwitchesOf(plan);
  const cancelScope = newCancelScope({ deps, switches, wrapper }, input.firstChildArgv);
  const [firstSwitch] = switches;
  const childId = crypto.randomUUID();
  if (firstSwitch === undefined) {
    return fixedChildController(input, { childId, cancelScope });
  }
  const parsedInitial = initialProgramOf({ executable, args, standInFlag: firstSwitch.standInFlag });
  const initial: InitialProgram = {
    ...parsedInitial,
    plainArgs: [...parsedInitial.plainArgs, ...(input.extraSuffix ?? [])],
  };
  const initialSwitch = initialActiveSwitchOf(switches, initial);
  const state: SwitchState = {
    deps,
    plan,
    wrapper,
    env: seatEnvOf(deps.env, plan),
    initial,
    switches,
    registration,
    isStdoutRelayed: input.isStdoutRelayed === true,
    isStartedOnTranslator: initialSwitch !== undefined,
    onChildStarted: input.onChildStarted,
    onInterceptControl: input.onInterceptControl,
    openTurn: input.openTurn,
    stdoutRelay: input.stdoutRelay,
    finished: Promise.withResolvers<ChildExit>(),
    swapsAllowed: Promise.withResolvers<void>(),
    current: firstChild,
    isSwitching: false,
    activeSwitch: initialSwitch,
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
    signal: (signal: string): void => state.current.signal(signal),
    allowSwaps: (): void => state.swapsAllowed.resolve(),
  };
}

export { createModelSwitchController };
