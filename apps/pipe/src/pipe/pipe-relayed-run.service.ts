import type { SeatdClient } from "@seatd/client/seatd-client";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { AdmitInput } from "./pipe-admit.service.ts";
import {
  type ChildSeatClient,
  type ChildSeatSource,
  type ChildSeatWatcher,
  clientOfSeatd,
  createChildSeatWatcher,
} from "./pipe-child-seats.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { createModelSwitchController } from "./pipe-model-switch.service.ts";
import type { ChildStartedOptions } from "./pipe-model-switch-swap.service.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { type AttachedProtocolRecorder, attachProtocolRecorder } from "./pipe-protocol-recorder.service.ts";
import { createRelay, type Insertion, type Relay } from "./pipe-relay.service.ts";
import type {
  ChildExit,
  ModelSwitchController,
  PipeChild,
  PipeRunDeps,
  Registration,
} from "./pipe-run.types.ts";
import { signalExitOf } from "./pipe-signals.policy.ts";
import {
  createRegistrationStartSessionInterceptor,
  type StartSessionInterceptor,
} from "./pipe-start-session.service.ts";
import { createStdoutRelay, type StdoutRelay } from "./pipe-stdout-relay.service.ts";

interface RelayedProgram {
  readonly deps: PipeRunDeps;
  readonly registration: Registration;
  readonly program: ModelSwitchController;
  readonly relay: Relay | undefined;
  readonly childSeats: ChildSeatWatcher | undefined;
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
  bindInput(insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void;
  drainOutput(): Promise<void>;
  readonly controllerHooks: {
    onChildStarted(child: PipeChild, options?: ChildStartedOptions): void;
    onInterceptControl(line: string): boolean;
    readonly openTurn: OpenTurnWatch;
    readonly stdoutRelay: Pick<StdoutRelay, "sessionId" | "takeModeSaid" | "absorbResponse">;
  };
}

function createDesktopOutputFacade(
  deps: Pick<PipeRunDeps, "desktop" | "err">,
  registration: Registration,
  firstChild: PipeChild,
): DesktopOutputFacade | undefined {
  const { desktop } = deps;
  if (registration.hostSession === undefined || desktop === undefined) {
    return undefined;
  }
  let interceptor: StartSessionInterceptor | undefined;
  let openTurn: OpenTurnWatch | undefined;
  const stdout = createStdoutRelay(desktop.write, {
    onLine: (line: string): void => {
      openTurn?.onChildLine(line);
      interceptor?.onChildLine(line);
    },
    onError: deps.err,
  });
  openTurn = createOpenTurnWatch(stdout, { frames: desktop.frames });
  interceptor = createRegistrationStartSessionInterceptor(registration, {
    bridge: desktop.startSession,
    writeToDesktop: (line: string): void => stdout.insertLine(line),
    onError: deps.err,
  });
  openTurn.attach(firstChild);
  const source: ChildSeatSource = {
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
  const baseChildSeats = createChildSeatWatcher({ source, stdout, onError: deps.err });
  return {
    childSeats: {
      ...baseChildSeats,
      stop: (): void => {
        interceptor.stop();
        baseChildSeats.stop();
      },
    },
    bindInput: (insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void =>
      interceptor.bindInsert(insert),
    drainOutput: (): Promise<void> => openTurn.drain(),
    controllerHooks: {
      onChildStarted: (child: PipeChild, options?: ChildStartedOptions): void => {
        if (options !== undefined) {
          interceptor.setActive(options.isNative);
        }
        openTurn.attach(child, options);
      },
      onInterceptControl: (line: string): boolean =>
        baseChildSeats.tryInterceptControl(line) || interceptor.tryInterceptStdin(line),
      openTurn,
      stdoutRelay: stdout,
    },
  };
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
  return {
    deps: activeDeps,
    registration,
    program,
    relay,
    childSeats: facade?.childSeats,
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
