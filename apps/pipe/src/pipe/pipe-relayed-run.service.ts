import type { SeatdClient } from "@seatd/client/seatd-client";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { AdmitInput } from "./pipe-admit.service.ts";
import type { ChildSeatWatcher } from "./pipe-child-seats.service.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import { createDesktopOutputFacade } from "./pipe-desktop-facade.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { createModelSwitchController } from "./pipe-model-switch.service.ts";
import { type AttachedProtocolRecorder, attachProtocolRecorder } from "./pipe-protocol-recorder.service.ts";
import { createRelay, type Relay } from "./pipe-relay.service.ts";
import type {
  ChildExit,
  ModelSwitchController,
  PipeChild,
  PipeRunDeps,
  Registration,
} from "./pipe-run.types.ts";
import { signalExitOf } from "./pipe-signals.policy.ts";
import { switchRefreshOf } from "./pipe-switch-routes.service.ts";
import type { BegunMessages } from "./pipe-turns-begun.service.ts";

interface RelayedProgram {
  readonly deps: PipeRunDeps;
  readonly registration: Registration;
  readonly program: ModelSwitchController;
  readonly relay: Relay | undefined;
  readonly childSeats: ChildSeatWatcher | undefined;
  readonly pipeControl: PipeControlRunner | undefined;
  readonly begunMessages: BegunMessages | undefined;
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

function registrationOf(deps: PipeRunDeps, input: RelayedInput): Registration {
  return {
    plan: input.plan,
    executable: input.executable,
    args: input.options.args,
    group: input.options.group,
    root: input.options.root,
    hostSession: hostSessionOf(deps.env),
    ...(input.options.kind !== undefined && { kind: input.options.kind }),
    ...(input.options.isEphemeral === true && { isEphemeral: true }),
    ...(input.options.tags !== undefined && { tags: input.options.tags }),
    client: input.client,
    pid: input.child.pid,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
}

function desktopIdle(
  relay: Relay,
  facade: ReturnType<typeof createDesktopOutputFacade>,
  options: { registration: Registration },
): boolean {
  return (
    facade !== undefined &&
    !relay.hasPendingInput() &&
    !facade.openTurn.isTurnOpen() &&
    !facade.openTurn.hasTurnStarted() &&
    !facade.openTurn.hasQueuedMessages() &&
    options.registration.swapInFlight === undefined
  );
}

function attachRelayedProgram(deps: PipeRunDeps, input: RelayedInput): RelayedProgram {
  const { child, options, executable, plan, extraSuffix, isStdoutRelayed } = input;
  const registration = registrationOf(deps, input);
  const recorder = attachProtocolRecorder(deps, options, registration);
  const activeDeps = recorder?.deps ?? deps;
  const facade = createDesktopOutputFacade(activeDeps, registration, child, extraSuffix ?? []);
  let relay: Relay | undefined;
  const program = createModelSwitchController({
    onTerminal: (): void => relay?.stop(),
    deps: activeDeps,
    plan,
    executable,
    args: options.args,
    ...(extraSuffix !== undefined && { extraSuffix }),
    registration,
    ...switchRefreshOf(deps, registration, options),
    firstChild: child,
    firstChildArgv: input.planned,
    isStdoutRelayed,
    ...(facade?.controllerHooks ?? recorder?.plainOutputHooks(child)),
  });
  if (child.input !== undefined) {
    const attached = createRelay(child.input, program.relayOptions, activeDeps.err);
    const insertLine = (line: string, isCurrent?: () => boolean): ReturnType<Relay["insert"]> =>
      attached.insert(line, isCurrent);
    facade?.bindInput(insertLine);
    activeDeps.bindManagedRelay?.(attached.insertManaged, () =>
      desktopIdle(attached, facade, { registration }),
    );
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
      heldChange: program.heldChange,
      timer: deps.timer,
    });
  }
  return {
    deps: activeDeps,
    registration,
    program,
    relay,
    childSeats: facade?.childSeats,
    pipeControl,
    begunMessages: facade?.openTurn,
    recorder,
    drainOutput: async (): Promise<void> => {
      relay?.stop();
      await facade?.openTurn.drain();
    },
  };
}

/** Waits for an attached program no seat is held for to end, carries the last of its output, and answers its exit. */
async function endWithoutSeat(attached: RelayedProgram): Promise<number> {
  const { deps, registration, program, childSeats, recorder, drainOutput } = attached;
  const exit = await program.exited;
  registration.isDone = true;
  childSeats?.stop();
  await drainOutput();
  await recorder?.finish();
  return exitCodeOf(deps, exit);
}

function exitCodeOf(deps: Pick<PipeRunDeps, "signals">, exit: ChildExit): number {
  return exit.code ?? signalExitOf(deps.signals, exit.signal);
}

export type { RelayedInput, RelayedProgram };
export { attachRelayedProgram, endWithoutSeat, exitCodeOf };
