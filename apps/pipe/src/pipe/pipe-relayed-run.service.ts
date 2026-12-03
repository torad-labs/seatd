import type { SeatdClient } from "@seatd/client/seatd-client";
import { modelSwitchesOf, type PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { AdmitInput } from "./pipe-admit.service.ts";
import {
  type ChildSeatClient,
  type ChildSeatSource,
  type ChildSeatWatcher,
  clientOfSeatd,
  createChildSeatWatcher,
} from "./pipe-child-seats.service.ts";
import { createPipeControl, type DesktopMcpChannel, type PipeControlRunner } from "./pipe-control.service.ts";
import type { DesktopOutput, DesktopRecord } from "./pipe-desktop.port.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { initialProgramOf, modelOfArgs } from "./pipe-model-switch.policy.ts";
import { createModelSwitchController } from "./pipe-model-switch.service.ts";
import type { ChildStartedOptions } from "./pipe-model-switch-swap.service.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { type AttachedProtocolRecorder, attachProtocolRecorder } from "./pipe-protocol-recorder.service.ts";
import { createQuestionTracker, type QuestionTracker } from "./pipe-questions.service.ts";
import { createRelay, type Insertion, type Relay } from "./pipe-relay.service.ts";
import type {
  ChildExit,
  ModelSwitchController,
  PipeChild,
  PipeRunDeps,
  Registration,
} from "./pipe-run.types.ts";
import { signalExitOf } from "./pipe-signals.policy.ts";
import { createStartFollow } from "./pipe-start-follow.service.ts";
import { createStartGate } from "./pipe-start-gate.service.ts";
import type { StartGate } from "./pipe-start-gate.types.ts";
import { notesSessionsOf } from "./pipe-start-launch.policy.ts";
import { effortOfArgs, type JsonObject, permissionModeOfArgs } from "./pipe-start-model.policy.ts";
import { createStdoutRelay, type StdoutRelay } from "./pipe-stdout-relay.service.ts";

interface RelayedProgram {
  readonly deps: PipeRunDeps;
  readonly registration: Registration;
  readonly program: ModelSwitchController;
  readonly relay: Relay | undefined;
  readonly childSeats: ChildSeatWatcher | undefined;
  readonly pipeControl: PipeControlRunner | undefined;
  readonly recorder: AttachedProtocolRecorder | undefined;
  drainOutput(): Promise<void>;
}

interface RelayedInput extends AdmitInput {
  readonly plan: PipeSpawnResult;
  readonly client: SeatdClient | undefined;
  readonly child: PipeChild;
  readonly planned: readonly string[];
  readonly isStdoutRelayed: boolean;
  readonly extraSuffix?: readonly string[];
}

interface DesktopOutputFacade {
  readonly childSeats: ChildSeatWatcher;
  readonly desktopMcp: DesktopMcpChannel;
  readonly questions: QuestionTracker;
  readonly openTurn: OpenTurnWatch;
  readonly stdout: StdoutRelay;
  bindInput(insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void;
  drainOutput(): Promise<void>;
  readonly controllerHooks: {
    onChildStarted(child: PipeChild, options?: ChildStartedOptions): void;
    onInterceptControl(line: string): boolean;
    readonly openTurn: OpenTurnWatch;
    readonly stdoutRelay: Pick<StdoutRelay, "sessionId" | "takeModeSaid" | "absorbResponse">;
  };
}

function createChildSeatSource(registration: Registration): ChildSeatSource {
  return {
    parentSeat: registration.plan.seat,
    get isDone(): boolean {
      return registration.isDone;
    },
    client: (): ChildSeatClient | undefined => {
      const { client } = registration;
      if (client === undefined || client.failure !== undefined) {
        return undefined;
      }
      return clientOfSeatd(client);
    },
  };
}

function buildDesktopFacade(input: {
  readonly desktop: DesktopOutput;
  readonly stdout: StdoutRelay;
  readonly openTurn: OpenTurnWatch;
  readonly calls: DesktopCalls;
  readonly gate: StartGate;
  readonly questions: QuestionTracker;
  readonly baseChildSeats: ChildSeatWatcher;
}): DesktopOutputFacade {
  const { desktop, stdout, openTurn, calls, gate, questions, baseChildSeats } = input;
  return {
    childSeats: {
      ...baseChildSeats,
      stop: (): void => {
        questions.stop();
        gate.stop();
        calls.stop();
        baseChildSeats.stop();
      },
    },
    desktopMcp: {
      bridge: desktop.startSession,
      forwardMcp: (
        serverName: string,
        message: DesktopRecord,
        callOptions?: { readonly timeoutMs?: number },
      ): Promise<JsonObject | undefined> => calls.forward(serverName, message, callOptions),
    },
    questions,
    openTurn,
    stdout,
    bindInput: (insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void => {
      gate.bindInsert(insert);
      questions.bindInsert(insert);
    },
    drainOutput: (): Promise<void> => openTurn.drain(),
    controllerHooks: {
      onChildStarted: (child: PipeChild, options?: ChildStartedOptions): void => {
        if (options !== undefined) {
          gate.onChildReplaced();
          questions.onChildReplaced();
        }
        openTurn.attach(child, options);
      },
      onInterceptControl: (line: string): boolean =>
        baseChildSeats.tryInterceptControl(line) ||
        questions.tryInterceptStdin(line) ||
        calls.tryTakeAnswer(line) ||
        gate.tryInterceptStdin(line),
      openTurn,
      stdoutRelay: stdout,
    },
  };
}

/** The program's own launch arguments, whichever program the launch names: plain, or a translator standing in. */
function programArgsOf(registration: Registration): readonly string[] {
  const [firstSwitch] = modelSwitchesOf(registration.plan);
  if (firstSwitch === undefined) {
    return registration.args;
  }
  const { executable, args } = registration;
  return initialProgramOf({ executable, args, standInFlag: firstSwitch.standInFlag }).plainArgs;
}

function createDesktopOutputFacade(
  deps: Pick<PipeRunDeps, "desktop" | "err" | "startRecords" | "now" | "sleep">,
  registration: Registration,
  firstChild: PipeChild,
): DesktopOutputFacade | undefined {
  const { desktop } = deps;
  const { hostSession } = registration;
  if (hostSession === undefined || desktop === undefined) {
    return undefined;
  }
  let gate: StartGate | undefined;
  let openTurn: OpenTurnWatch | undefined;
  let questions: QuestionTracker | undefined;
  const stdout = createStdoutRelay(desktop.write, {
    onLine: (line: string): void => {
      openTurn?.onChildLine(line);
      questions?.onChildLine(line);
    },
    takeLine: (line: string): boolean => gate?.takeChildLine(line) === true,
    onError: deps.err,
  });
  const watch = createOpenTurnWatch(stdout, { frames: desktop.frames });
  openTurn = watch;
  const calls = createDesktopCalls({
    writeToDesktop: (line: string): void => stdout.insertLine(line),
    onError: deps.err,
  });
  const args = programArgsOf(registration);
  const store = deps.startRecords;
  gate = createStartGate(
    {
      hostSession,
      args,
      family: notesSessionsOf(args),
      store,
      follow: createStartFollow({
        hostSession,
        store,
        forward: calls.forward,
        onError: deps.err,
        sleep: deps.sleep,
      }),
      writeToDesktop: (line: string): void => stdout.insertLine(line),
      onAnsweredHere: (requestId: string): void => watch.clearProgramRequest(requestId),
      onError: deps.err,
      ...(deps.now !== undefined && { now: deps.now }),
    },
    { model: modelOfArgs(args), effort: effortOfArgs(args), mode: permissionModeOfArgs(args) },
  );
  questions = createQuestionTracker({
    bridge: desktop.startSession,
    frames: desktop.frames,
    stdout,
    openTurn,
  });
  openTurn.attach(firstChild);
  const baseChildSeats = createChildSeatWatcher({
    source: createChildSeatSource(registration),
    stdout,
    onError: deps.err,
  });
  return buildDesktopFacade({ desktop, stdout, openTurn, calls, gate, questions, baseChildSeats });
}

function registrationOf(deps: PipeRunDeps, input: RelayedInput): Registration {
  return {
    plan: input.plan,
    executable: input.executable,
    args: input.options.args,
    group: input.options.group,
    root: input.options.root,
    hostSession: hostSessionOf(deps.env),
    client: input.client,
    pid: input.child.pid,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
}

function attachRelayedProgram(deps: PipeRunDeps, input: RelayedInput): RelayedProgram {
  const { child, options, executable, plan, extraSuffix, isStdoutRelayed } = input;
  const registration = registrationOf(deps, input);
  const recorder = attachProtocolRecorder(deps, options, registration);
  const activeDeps = recorder?.deps ?? deps;
  const facade = createDesktopOutputFacade(activeDeps, registration, child);
  const program = createModelSwitchController({
    deps: activeDeps,
    plan,
    executable,
    args: options.args,
    ...(extraSuffix !== undefined && { extraSuffix }),
    registration,
    firstChild: child,
    firstChildArgv: input.planned,
    isStdoutRelayed,
    ...(facade?.controllerHooks ?? recorder?.plainOutputHooks(child)),
  });
  let relay: Relay | undefined;
  if (child.input !== undefined) {
    const attached = createRelay(child.input, program.relayOptions, activeDeps.err);
    facade?.bindInput((line: string, isCurrent?: () => boolean) => attached.insert(line, isCurrent));
    relay = attached;
  }
  let pipeControl: PipeControlRunner | undefined;
  if (facade !== undefined) {
    pipeControl = createPipeControl({
      desktopMcp: facade.desktopMcp,
      relay,
      stdout: facade.stdout,
      openTurn: facade.openTurn,
      questions: facade.questions,
    });
  }
  return {
    deps: activeDeps,
    registration,
    program,
    relay,
    childSeats: facade?.childSeats,
    pipeControl,
    recorder,
    drainOutput: async (): Promise<void> => {
      await facade?.drainOutput();
    },
  };
}

function exitCodeOf(deps: Pick<PipeRunDeps, "signals">, exit: ChildExit): number {
  return exit.code ?? signalExitOf(deps.signals, exit.signal);
}

export type { RelayedProgram };
export { attachRelayedProgram, exitCodeOf };
