import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import { createExecutableLookup } from "#adapters/host-files/executable-lookup.adapter.ts";
import { createOutputLogs } from "#adapters/host-files/output-log.adapter.ts";
import { createProcForeground } from "#adapters/process-observation/foreground.adapter.ts";
import { createSeatProcessInspection } from "#adapters/process-observation/seat-process-inspection.adapter.ts";
import { createPidControl } from "#adapters/process-signals/pid-control.adapter.ts";
import { createSessionNameLines } from "#adapters/transcripts/session-name-lines.adapter.ts";
import { createTranscriptLocator } from "#adapters/transcripts/transcript-locator.adapter.ts";
import { createEventService, type EventService } from "#features/events/events.service.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type { EpisodeExtensions } from "#features/seats/episode-extensions.port.ts";
import { createSeatRepositoryMemory } from "#features/seats/seat.repository.memory.ts";
import {
  createSeatService,
  type SeatNameFold,
  type SeatService,
  type SeatServiceDeps,
} from "#features/seats/seat.service.ts";
import type { SeatCredentials } from "#features/seats/seat-credentials.port.ts";
import type { TreeStop } from "#features/seats/seat-pipe.port.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { DraftSubmitService } from "#features/submit/draft-submit.service.ts";
import type { SubmitService } from "#features/submit/submit.service.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { createSeatInputGate, type SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { nudgingParents } from "./child-seat-nudges.ts";
import type { Containment } from "./containment.ts";
import { createSeatCredentials } from "./daemon-access.ts";
import type { RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { harnessOfSeat } from "./fleet-bridges.ts";
import { type LaunchNamingParts, launchArgumentsOf } from "./launch-naming.ts";
import type { ModelSwitchSource } from "./model-switch-source.ts";
import { cleanCancelledRecoveryScopes } from "./recovery-scopes.ts";
import {
  createReplySlot,
  createSeatChangeFeed,
  createSeatDraftSubmit,
  createSeatScreenService,
  createSeatSubmit,
  type SeatChangeFeed,
  type SeatSubmitDeps,
  seatNoticesOf,
  seatScreensOf,
} from "./seat-bridges.ts";
import { isolationFor } from "./seat-isolation.ts";
import { foldRenamedSeat } from "./seat-renames.ts";

/** What the seat service is built from, beside the base every part stands on. */
interface SeatServiceParts {
  readonly config: DaemonConfig;
  readonly base: RootBase;
  readonly events: EventService;
  readonly screens: ScreenService;
  readonly credentials: SeatCredentials;
  readonly seatInput: SeatInputGate;
  readonly scopes: SeatScopes;
  readonly membership: ContainmentMembership;
  readonly trees: TreeStop;
  readonly episodes: EpisodeExtensions;
  readonly seatChanges: SeatChangeFeed;
  /** A pipe seat's model switches, its profile's with the Splice map it names laid over them. */
  readonly modelSwitches: ModelSwitchSource;
  /** Where the harnesses' transcripts are, which a launch reads its session's names from; absent, the daemon's home. */
  readonly transcriptHomeDir: string | undefined;
  cleanupRecoveryScopes(): Promise<boolean>;
}

/**
 * How seats are named (docs/architecture.md): a launch names its harness session after the seat, a rename of a
 * running seat is kept for the next daemon, and a renamed seat whose process ended moves its episode and its
 * declaration to the name it is called by.
 */
function seatNamingOf(
  config: DaemonConfig,
  base: RootBase,
  transcriptHomeDir: string | undefined,
): Pick<SeatServiceDeps, "seatNames" | "onNameFolded" | "launchArguments"> {
  const launchNaming: LaunchNamingParts = {
    profileOfLaunch: (launch: Parameters<LaunchNamingParts["profileOfLaunch"]>[0]) =>
      config.harnesses.profileOfLaunch(launch),
    homeDir: transcriptHomeDir ?? config.trustSettings.homeDir,
    lines: createSessionNameLines(),
    locator: createTranscriptLocator(),
  };
  return {
    seatNames: base.storage.seatNames,
    onNameFolded: (fold: SeatNameFold): void => {
      foldRenamedSeat(
        {
          declarations: base.storage.declarations,
          episodes: base.storage.episodes,
          results: base.storage.results,
          logger: base.logger,
          now: (): number => base.clock.now(),
        },
        fold,
      );
    },
    launchArguments: (
      launch: Parameters<NonNullable<SeatServiceDeps["launchArguments"]>>[0],
    ): readonly string[] => launchArgumentsOf(launchNaming, launch),
  };
}

/**
 * The host's process signals as the seat service asks them: a pipe seat's process signalled and stopped by its life,
 * and which life each seat's leader is.
 */
function processControlsOf(base: RootBase, trees: TreeStop): Pick<SeatServiceDeps, "pids" | "lives"> {
  const signals = createProcessSignals({ facts: base.processFacts });
  return { pids: { ...createPidControl({ signals }), ...trees }, lives: signals };
}

function createSeats(parts: SeatServiceParts): SeatService {
  const { config, base, events, screens, seatChanges } = parts;
  return createSeatService({
    pipeGeneration: base.ids.uuid(),
    isolation: isolationFor(parts),
    launcher: base.seatProcesses.launcher,
    outputLogs: createOutputLogs(config.rootDir),
    foreground: createProcForeground({ facts: base.processFacts }),
    processInspector: createSeatProcessInspection({
      observer: base.processObserver,
      facts: base.processFacts,
    }),
    ...processControlsOf(base, parts.trees),
    daemonPid: config.pid,
    pipeUsageOf: (executable: AbsolutePath): "turn" | undefined =>
      config.harnesses.profileOfLaunch({ executable, isShell: false })?.pipeUsage,
    pipeModelSwitchOf: (executable: AbsolutePath): PipeModelSwitch | undefined =>
      parts.modelSwitches.planSwitchesOf(executable).modelSwitch,
    pipeModelSwitchesOf: (executable: AbsolutePath): readonly PipeModelSwitch[] | undefined =>
      parts.modelSwitches.planSwitchesOf(executable).modelSwitches,
    holding: base.holding,
    scopes: parts.scopes,
    membership: parts.membership,
    registry: createSeatRepositoryMemory(),
    episodes: base.seatProcesses.episodes,
    journal: base.storage.journal,
    storage: base.storage.seatStorage,
    credentials: parts.credentials,
    screens: seatScreensOf(screens),
    facts: seatChanges,
    // What the extensions answer for an episode, the spawn reply appends after the core's keys.
    extensions: parts.episodes,
    notices: seatNoticesOf(events),
    trust: { settings: config.trustSettings, files: createExecutableLookup() },
    clock: base.clock,
    logger: base.logger,
    limits: config.seatLimits,
    seatInput: parts.seatInput,
    isRecoveryCancelled: (seat: SeatName, attempt: string): boolean =>
      base.storage.recovery.isAttemptCancelled(seat, attempt),
    isRecoveryPending: (seat: SeatName, attempt: string): boolean =>
      base.storage.recovery.isAttemptPending(seat, attempt),
    recordRecoveryScope: (launch: {
      readonly seat: SeatName;
      readonly attempt: string;
      readonly scope: ScopeName;
    }): boolean => base.storage.recovery.recordScope(launch.seat, launch.attempt, { scope: launch.scope }),
    cleanupCancelledRecoveryScopes: parts.cleanupRecoveryScopes,
    ...seatNamingOf(config, base, parts.transcriptHomeDir),
  });
}

/** The two ways the seats' input is submitted: the closed loop, and Enter on a draft already in the box. */
function seatSubmitsOf(deps: SeatSubmitDeps): Pick<SeatsGraph, "submit" | "draftSubmit"> {
  return { submit: createSeatSubmit(deps), draftSubmit: createSeatDraftSubmit(deps) };
}

export interface SeatsDeps {
  readonly config: DaemonConfig;
  readonly base: RootBase;
  /** The containment seats run in, as composition/containment.ts chose it. */
  readonly containment: Pick<Containment, "scopes" | "membership" | "trees">;
  /** The home folder the harnesses' transcripts are under, as the fleet reads them, absent the daemon's own. */
  readonly edges: {
    readonly transcriptHomeDir?: string | undefined;
  };
  /** What the extensions this daemon runs answer for an episode that opens. */
  readonly episodes: EpisodeExtensions;
  /** A pipe seat's model switches (model-switch-source.ts). */
  readonly modelSwitches: ModelSwitchSource;
}

/** The features that stand on seats: events, screens, the seat service, and submit. */
export interface SeatsGraph {
  readonly events: EventService;
  readonly screens: ScreenService;
  readonly seats: SeatService;
  /** One input gate for every writer to a seat (kernel/seat-input-gate.ts). */
  readonly seatInput: SeatInputGate;
  readonly submit: SubmitService;
  /** Enter pressed at most once on text already in a seat's input box, for the submitDraft verb. */
  readonly draftSubmit: DraftSubmitService;
  /** Every change to a seat's record or screen, which the server's waiting calls watch. */
  readonly seatChanges: SeatChangeFeed;
  /** A seat's screen is read as the harness its executable is, declared or not (docs/harness-profiles.md section 4). */
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  cleanupRecoveryScopes(): Promise<boolean>;
}

/**
 * Events needs nothing from the seats: the seat service's notices reach it, and a screen fault reaches
 * the seat machine from the seat service's own data listener. Each path that types
 * into a seat takes the input gate's turn once: the seat service's write for the write and sendKey
 * verbs and the wake turn, the submit service's submit for the submit verb, and messaging around the
 * pump's whole actuation. The submit loop and the pump's bridge type through the turnless paths below
 * their turn.
 */
export function buildSeats(deps: SeatsDeps): SeatsGraph {
  const { config, base } = deps;
  let seatsOrUndefined: SeatService | undefined;
  const events = nudgingParents(
    createEventService({ limits: config.eventLimits, logger: base.logger }),
    () => seatsOrUndefined,
  );
  const replies = createReplySlot();
  const screens = createSeatScreenService({
    engines: base.screenEngines,
    events,
    replies,
    clock: base.clock,
    logger: base.logger,
  });
  const credentials = createSeatCredentials(base.access, base.revocation);
  const seatInput = createSeatInputGate();
  const seatChanges = createSeatChangeFeed(base.logger);
  const { scopes, membership, trees } = deps.containment;
  const cleanupRecoveryScopes = (): Promise<boolean> =>
    cleanCancelledRecoveryScopes({ recovery: base.storage.recovery, scopes, logger: base.logger });
  const seats = createSeats({
    config,
    base,
    events,
    screens,
    credentials,
    transcriptHomeDir: deps.edges.transcriptHomeDir,
    seatInput,
    scopes,
    membership,
    trees,
    episodes: deps.episodes,
    seatChanges,
    modelSwitches: deps.modelSwitches,
    cleanupRecoveryScopes,
  });
  replies.sink = seats;
  seatsOrUndefined = seats;
  const harnessOf = (seat: SeatName): HarnessProfile | undefined =>
    harnessOfSeat(seat, { seats, harnesses: config.harnesses });
  const submits = seatSubmitsOf({
    seats,
    screens,
    seatInput,
    harnessOf,
    clock: base.clock,
    limits: config.submitLimits,
    logger: base.logger,
  });
  return { events, screens, seats, seatInput, ...submits, seatChanges, harnessOf, cleanupRecoveryScopes };
}

export function inputWatcher({
  seatChanges,
  screens,
  seats,
}: Pick<SeatsGraph, "seatChanges" | "screens" | "seats">): (seat: SeatName, ready: () => void) => () => void {
  return (seat: SeatName, ready: () => void): (() => void) => {
    const record = seatChanges.watch(seat, ready);
    const frame = screens.watchRevision(seat, ready);
    const ask = seats.pipes.inputs.watchAsk(seat, ready);
    return (): void => {
      record();
      frame();
      ask();
    };
  };
}
