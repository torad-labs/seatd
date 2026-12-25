import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import { modelSwitchesOf } from "@seatd/protocol/verb-pipe-seat-results";
import { isToldLine } from "../acp/acp-notifications.policy.ts";
import {
  type AcceptedSettings,
  createAcceptedSettings,
  launchSettings,
} from "./pipe-accepted-settings.service.ts";
import {
  type ChildSeatClient,
  type ChildSeatSource,
  type ChildSeatWatcher,
  clientOfSeatd,
  createChildSeatWatcher,
} from "./pipe-child-seats.service.ts";
import type { DesktopOutput, DesktopRecord } from "./pipe-desktop.port.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";
import type { DesktopMcpChannel } from "./pipe-desktop-control.service.ts";
import { createFleetReport, type FleetReport } from "./pipe-fleet-report.service.ts";
import { createModeWatch, launchModes, type ModeWatch } from "./pipe-mode-watch.service.ts";
import { initialProgramOf } from "./pipe-model-switch.policy.ts";
import type { ChildStartedOptions } from "./pipe-model-switch-swap.types.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { DecodedChildLine } from "./pipe-open-turn-output.service.ts";
import { createQuestionTracker, type QuestionTracker } from "./pipe-questions.service.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import type { PipeChild, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { createStartFollow } from "./pipe-start-follow.service.ts";
import { createStartGate } from "./pipe-start-gate.service.ts";
import type { StartGate } from "./pipe-start-gate.types.ts";
import { createLateStart, type LateStart } from "./pipe-start-late.service.ts";
import { isFirstLaunch, notesSessionsOf } from "./pipe-start-launch.policy.ts";
import type { JsonObject } from "./pipe-start-model.policy.ts";
import { createStdoutRelay, type StdoutRelay, type SwitchStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * What a Desktop pipe seat's launcher puts between its program and Claude Desktop: the stdout relay, the turn watch,
 * the question tracker, the child-seat watcher, Desktop's own calls, the start gate, and the seat's one
 * permission-mode watch (`pipe-mode-watch.service.ts`), which the model switch and the start gate both read. A seat
 * with no Desktop session has none of this and its program's output passes as it was written.
 */

interface DesktopOutputFacade {
  readonly childSeats: ChildSeatWatcher;
  readonly desktopMcp: DesktopMcpChannel;
  readonly questions: QuestionTracker;
  readonly openTurn: OpenTurnWatch;
  readonly stdout: StdoutRelay;
  bindInput(insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void;
  readonly controllerHooks: {
    onChildStarted(child: PipeChild, options?: ChildStartedOptions): void;
    onInterceptControl(line: string): boolean;
    readonly openTurn: OpenTurnWatch;
    readonly stdoutRelay: SwitchStdoutRelay;
    readonly modes: ModeWatch;
    readonly settings: AcceptedSettings;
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
  readonly late: LateStart | undefined;
  readonly questions: QuestionTracker;
  readonly baseChildSeats: ChildSeatWatcher;
  readonly fleet: FleetReport | undefined;
  readonly modes: ModeWatch;
  readonly settings: AcceptedSettings;
}): DesktopOutputFacade {
  const { desktop, stdout, openTurn, calls, gate, questions, baseChildSeats, modes, settings } = input;
  return {
    childSeats: {
      ...baseChildSeats,
      stop: (): void => {
        questions.stop();
        gate.stop();
        input.late?.stop();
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
    controllerHooks: {
      onChildStarted: (child: PipeChild, options?: ChildStartedOptions): void => {
        if (options !== undefined) {
          gate.onChildReplaced();
          questions.onChildReplaced();
          input.fleet?.onChildReplaced(options.isNative);
        }
        openTurn.attach(child, options);
      },
      onInterceptControl: (line: string): boolean => {
        input.late?.onControlLine(line);
        return (
          baseChildSeats.tryInterceptControl(line) ||
          questions.tryInterceptStdin(line) ||
          calls.tryTakeAnswer(line) ||
          gate.tryInterceptStdin(line)
        );
      },
      openTurn,
      stdoutRelay: stdout,
      modes,
      settings,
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

/** The launcher's start gate, which answers the program's `start_session` calls and reads the seat's mode watch. */
function startGateOf(input: {
  readonly deps: Pick<PipeRunDeps, "err" | "startRecords" | "now" | "sleep">;
  readonly hostSession: string;
  readonly args: readonly string[];
  readonly calls: DesktopCalls;
  readonly openTurn: OpenTurnWatch;
  readonly modes: ModeWatch;
  readonly settings: AcceptedSettings;
}): StartGate {
  const { deps, hostSession, args, calls, openTurn, modes, settings } = input;
  const store = deps.startRecords;
  return createStartGate({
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
    onAnsweredHere: (requestId: string): void => openTurn.clearProgramRequest(requestId),
    modes,
    settings,
    onError: deps.err,
    ...(deps.now !== undefined && { now: deps.now }),
  });
}

/** What puts in place a model or effort asked of this session too late for its launch; none once it had a turn. */
function lateStartOf(
  deps: Pick<PipeRunDeps, "err" | "startRecords" | "now">,
  launch: { readonly hostSession: string; readonly args: readonly string[]; readonly calls: DesktopCalls },
): LateStart | undefined {
  const { hostSession, args, calls } = launch;
  if (deps.startRecords === undefined || !isFirstLaunch(args)) {
    return undefined;
  }
  return createLateStart({
    hostSession,
    args,
    store: deps.startRecords,
    forward: calls.forward,
    onError: deps.err,
    now: deps.now ?? Date.now,
  });
}

function modeWatchOn(
  launched: ReturnType<typeof launchModes>,
  stdout: StdoutRelay,
  openTurn: OpenTurnWatch,
): ModeWatch {
  return createModeWatch(launched, {
    takeSaid: (): string | undefined => stdout.takeModeSaid(),
    endSaid: (): void => stdout.endModeSaid(),
    onAccepted: (line: string, answer: { accept(): void; refuse(): void }): void =>
      openTurn.onAccepted(line, answer),
  });
}

function createDesktopOutputFacade(
  deps: Pick<PipeRunDeps, "desktop" | "err" | "programFacts" | "startRecords" | "now" | "sleep">,
  registration: Registration,
  firstChild: PipeChild,
  extraSuffix: readonly string[],
): DesktopOutputFacade | undefined {
  const { desktop } = deps;
  const { hostSession } = registration;
  if (hostSession === undefined || desktop === undefined) {
    return undefined;
  }
  let fleet: FleetReport | undefined;
  if (deps.programFacts !== undefined && registration.client?.hasCapability(FLEET_CAPABILITY) === true) {
    fleet = createFleetReport(registration, deps.programFacts, deps);
  }
  const stdout = createStdoutRelay(desktop.write, {
    onLine: (line: string): void => openTurn.onChildLine(line),
    takeLine: (line: string): boolean => isToldLine(line) || gate.takeChildLine(line),
    onError: deps.err,
  });
  const openTurn = createOpenTurnWatch(stdout, {
    frames: desktop.frames,
    onTurn: (isOpen: boolean): void => {
      fleet?.onTurn(isOpen);
      late?.onTurn(isOpen);
    },
    onCurrentLine: (line: string, decoded?: DecodedChildLine): void => questions.onChildLine(line, decoded),
  });
  const calls = createDesktopCalls({
    writeToDesktop: (line: string): void => stdout.insertLine(line),
    onError: deps.err,
  });
  const args = programArgsOf(registration);
  // The seat's one permission-mode watch: the switch starts a replacement in what it holds, the gate only reads it.
  const modes = modeWatchOn(launchModes(args, extraSuffix), stdout, openTurn);
  const settings = createAcceptedSettings(launchSettings(args), {
    onAccepted: openTurn.onAccepted,
    onHeld: (): void => gate.onSettingsHeld(),
  });
  const gate = startGateOf({ deps, hostSession, args, calls, openTurn, modes, settings });
  const late = lateStartOf(deps, { hostSession, args, calls });
  const questions = createQuestionTracker({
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
  return buildDesktopFacade({
    desktop,
    stdout,
    openTurn,
    calls,
    gate,
    late,
    questions,
    baseChildSeats,
    fleet,
    modes,
    settings,
  });
}

export type { DesktopOutputFacade };
export { createDesktopOutputFacade };
