import type { SeatdClient } from "@seatd/client/seatd-client";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { AdmitInput } from "./pipe-admit.service.ts";
import { type ChildSeatWatcher, createDesktopOutputFacade } from "./pipe-child-seats.service.ts";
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

interface RelayedProgram {
  readonly deps: PipeRunDeps;
  readonly registration: Registration;
  readonly program: ModelSwitchController;
  readonly relay: Relay | undefined;
  readonly childSeats: ChildSeatWatcher | undefined;
  readonly recorder: AttachedProtocolRecorder | undefined;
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
  let recorder: AttachedProtocolRecorder | undefined;
  if (input.client !== undefined) {
    recorder = attachProtocolRecorder(deps, options, registration);
  }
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
    facade?.bindInput((line: string) => attached.insert(line));
    relay = attached;
  }
  return { deps: activeDeps, registration, program, relay, childSeats: facade?.childSeats, recorder };
}

function exitCodeOf(deps: Pick<PipeRunDeps, "signals">, exit: ChildExit): number {
  return exit.code ?? signalExitOf(deps.signals, exit.signal);
}

export type { RelayedProgram };
export { attachRelayedProgram, exitCodeOf };
