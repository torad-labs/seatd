import { createExecutableLookup } from "#adapters/host-files/executable-lookup.adapter.ts";
import { createLiveSessionRegistry } from "#adapters/host-files/live-session-registry.adapter.ts";
import { createProcessActivityReader } from "#adapters/transcripts/process-activity.adapter.ts";
import type { SeatReader } from "#adapters/transcripts/seat-reader.types.ts";
import { createSessionNameLines } from "#adapters/transcripts/session-name-lines.adapter.ts";
import { fileIdentity } from "#adapters/transcripts/transcript-bytes.adapter.ts";
import type { ActivityRecorder } from "#features/activity-history/activity-recorder.service.ts";
import type { DeclarationRead } from "#features/declarations/declaration.types.ts";
import {
  createDeclarationsService,
  type DeclarationsService,
} from "#features/declarations/declarations.service.ts";
import type { RunningSession } from "#features/declarations/running-session.port.ts";
import type { SessionRegistryLayout } from "#features/harnesses/harness.types.ts";
import { DEFAULT_MAX_CLAIM_KEYS } from "#features/messaging/delivery.policy.ts";
import type { MessageChannel } from "#features/messaging/message-channel.port.ts";
import { createMessagingService, type MessagingService } from "#features/messaging/messaging.service.ts";
import type { MessagingVerbPorts } from "#features/messaging/messaging-verbs.handler.ts";
import type { TranscriptPort } from "#features/messaging/transcript.port.ts";
import type { SeatSessionNames } from "#features/names/seat-session-names.port.ts";
import type { SessionBinding } from "#features/sessions/session-binding.repository.ts";
import type { SessionIdentity } from "#features/sessions/session-identity.port.ts";
import { createStatusService, type StatusService } from "#features/status/status.service.ts";
import type { StatusReadingsPort } from "#features/status/status-readings.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { activityRecorderOf } from "./daemon-activity-history.ts";
import { type DaemonSlot, isDaemonReady, type RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { inputWatcher, type SeatsGraph } from "./daemon-seats.ts";
import {
  createDeclarationReader,
  createSeatProcessReader,
  createStatusActivityBridge,
  createStatusDeclarationsBridge,
  createStatusEpisodesBridge,
  createStatusProcessBridge,
  createStatusScreenBridge,
  createStatusTranscriptBridge,
  declaredHarnessesOf,
  type TranscriptLookup,
} from "./fleet-bridges.ts";
import { fleetTranscriptsOf, recorderOf } from "./fleet-transcripts.ts";
import { createMessageChannels } from "./message-channels.ts";
import { createMessagingSubmitBridge } from "./messaging-submit-bridge.ts";
import { createSeatControlBridge } from "./seat-control-bridge.ts";
import { processReadsOf } from "./seat-reading.ts";
import { createSeatSessionNames } from "./session-names.ts";

type ReadDeclaration = (seat: SeatName) => DeclarationRead | undefined;

function activityReaderOf(
  deps: FleetDeps,
  reader: SeatReader,
): ReturnType<typeof createStatusActivityBridge> {
  const { base, seatsGraph } = deps;
  // Dated by the kernel's start, so a seat a restart took over still counts the turns its process ended.
  const processOf = createSeatProcessReader({
    seats: seatsGraph.seats,
    episodes: base.seatProcesses.episodes,
    leaderStart: base.leaderStart,
  });
  return createStatusActivityBridge({
    startedAtOf: (seat: SeatName) => processOf(seat)?.startedAtMs,
    transcripts: reader,
    screens: seatsGraph.screens,
    clock: base.clock,
    harnessOf: seatsGraph.harnessOf,
    readProcesses: createProcessActivityReader({
      reads: processReadsOf(base.givenObserver, reader),
      readInput: base.holding?.observeInput,
      processOf,
    }),
  });
}

/** The registry of external live session holders, resolved from the live harness catalog. */
function liveSessionRegistryOf(deps: FleetDeps): ReturnType<typeof createLiveSessionRegistry> {
  return createLiveSessionRegistry({
    homeDir: deps.transcriptHomeDir ?? deps.config.trustSettings.homeDir,
    registryOf: (provider: string): SessionRegistryLayout | undefined =>
      deps.config.harnesses.profileOf(provider)?.sessionRegistry,
    facts: deps.base.processFacts,
  });
}

function statusOf(
  deps: FleetDeps,
  reader: SeatReader,
  options: { readonly readDeclaration: ReadDeclaration; readonly readings: StatusReadingsPort },
): StatusService {
  const { base, seatsGraph } = deps;
  return createStatusService({
    activity: activityReaderOf(deps, reader),
    process: createStatusProcessBridge(seatsGraph.seats),
    screen: createStatusScreenBridge(seatsGraph.screens),
    episodes: createStatusEpisodesBridge(base.seatProcesses.episodes),
    declarations: createStatusDeclarationsBridge(options.readDeclaration),
    transcript: createStatusTranscriptBridge(reader),
    readings: options.readings,
    clock: base.clock,
    logger: base.logger,
  });
}

/**
 * A binding's every field and the file now at its path, so a binding changed in any of them, or its file replaced in
 * place, reads as another. A file that cannot be stat'ed reads as its error.
 */
function bindingKeyOf(binding: SessionBinding | undefined): string | undefined {
  if (binding === undefined) {
    return undefined;
  }
  let standing: string | undefined;
  try {
    standing = fileIdentity(binding.path);
  } catch (error) {
    // The lookup the mark leads to reads the file itself and says what is wrong with it.
    standing = `unreadable: ${String(error)}`;
  }
  return JSON.stringify({ ...binding, standing });
}

/** Each running seat's harness session as the names that follow it read it (docs/architecture.md). */
function seatSessionsOf(deps: FleetDeps, transcripts: TranscriptLookup): SeatSessionNames {
  const { config, base, seatsGraph } = deps;
  return createSeatSessionNames({
    seats: seatsGraph.seats,
    activityOf: seatsGraph.screens.activityOf,
    bindingOf: (seat: SeatName): string | undefined => bindingKeyOf(base.storage.sessionBindings.get(seat)),
    harnessOf: seatsGraph.harnessOf,
    transcripts,
    envOf: (seat: SeatName): Readonly<Record<string, string>> =>
      base.seatProcesses.environmentOf(seat) ?? config.seatEnv,
    homeDir: deps.transcriptHomeDir ?? config.trustSettings.homeDir,
    lines: createSessionNameLines(),
    declarations: base.storage.declarations,
    now: (): number => base.clock.now(),
  });
}

/** Each pipe seat's program inbox, the one way a message reaches a seat with no terminal (docs/architecture.md). */
function messageChannelsOf(deps: FleetDeps, sessions: SessionIdentity): MessageChannel {
  const { config, base, seatsGraph } = deps;
  const { seats } = seatsGraph;
  return createMessageChannels({
    clock: base.clock,
    homeDir: deps.transcriptHomeDir ?? config.trustSettings.homeDir,
    observer: base.processObserver,
    pidDomain: base.host.machine.pidDomain(),
    sessions,
    pipeInputs: seats.pipes.inputs,
    harnessOf: seatsGraph.harnessOf,
    isPipeSeat: (seat: SeatName): boolean => seats.isPipeSeat(seat),
    processOf: createSeatProcessReader({
      seats,
      episodes: base.seatProcesses.episodes,
      leaderStart: base.leaderStart,
    }),
    envOf: (seat: SeatName): Readonly<Record<string, string>> =>
      base.seatProcesses.environmentOf(seat) ?? config.seatEnv,
  });
}

function messagingOf(deps: FleetDeps, transcripts: TranscriptLookup): MessagingService {
  const { config, base, seatsGraph } = deps;
  const { seats, screens, submit } = seatsGraph;
  return createMessagingService({
    watchInput: inputWatcher(seatsGraph),
    channels: messageChannelsOf(deps, transcripts),
    repository: base.storage.deliveries,
    ids: base.ids,
    clock: base.clock,
    logger: base.logger,
    submit: createMessagingSubmitBridge({
      seats,
      screens,
      submit,
      harnessOf: seatsGraph.harnessOf,
      isDaemonReady: (): boolean => isDaemonReady(deps.daemon),
    }),
    transcripts,
    seatInput: seatsGraph.seatInput,
    maxClaimKeys: DEFAULT_MAX_CLAIM_KEYS,
    pasteConfirmWindowMs: config.pasteConfirmWindowMs,
    modalHoldWindowMs: config.modalHoldWindowMs,
    inputWaitWindowMs: config.inputWaitWindowMs,
    draftWaitWindowMs: config.draftWaitWindowMs,
  });
}

/** What the server asks of managed sessions, and tells them. */
interface ManagedSeam {
  readonly message: NonNullable<MessagingVerbPorts["managedMessage"]>;
  stopped(stop: { readonly seat: SeatName; readonly label: string | undefined }): void;
}

/** What the fleet is built from: the base and the seats beneath it, and where the daemon will be. */
export interface FleetDeps {
  readonly managed?: ManagedSeam | undefined;
  readonly onActivityReading?: StatusReadingsPort["noted"];
  readonly observer?:
    | (StatusReadingsPort & {
        readonly fact: Parameters<SeatsGraph["seatChanges"]["subscribe"]>[0];
        renamed(seat: SeatName): void;
      })
    | undefined;
  readonly config: DaemonConfig;
  readonly base: RootBase;
  readonly seatsGraph: SeatsGraph;
  readonly daemon: DaemonSlot;
  /**
   * The home folder the harness profiles' transcript folders are under. Absent, it is the daemon's
   * own home from the trust settings. A test points it at a folder it owns.
   */
  readonly transcriptHomeDir: string | undefined;
  /** What the fleet's seat reader is ended with when the daemon closes. */
  readonly stack: AsyncDisposableStack;
}

/** The features that read and write the fleet's declarations, messages and status. */
export interface FleetGraph {
  readonly managed?: ManagedSeam | undefined;
  readonly renamed?: ((seat: SeatName) => void) | undefined;
  readonly sessions?: SessionIdentity;
  /** Where each seat's transcript is, which a pipe seat's inbox reads (docs/harness-profiles.md section 14). */
  readonly transcripts: Pick<TranscriptPort, "locate">;
  /** Each running seat's harness session as the names that follow it read it (docs/architecture.md). */
  readonly seatSessions?: SeatSessionNames | undefined;
  readonly declarations: DeclarationsService;
  readonly messaging: MessagingService;
  readonly status: StatusService;
  /** Each seat's record of the activity status reports, which status feeds with every reading it makes. */
  readonly activityRecorder: ActivityRecorder;
}

/**
 * One declaration repository feeds all four readers: the declarations service writes it, and the
 * transcript lookup and the status bend read it, so none of them can see a different seat template.
 * The declarations service and the transcript lookup meet both ways: restart asks the lookup which
 * session a live seat runs when its profile finds sessions rather than pins them, and the lookup hands
 * every session it finds from a seat's process to the service to record. Both come with the process
 * that found them, so the service records a session from a process it started or took over, and never from a launch argument over one it recorded
 * (docs/cli-reference.md section 3.3).
 */
export function buildFleet(deps: FleetDeps): FleetGraph {
  const { config, base, seatsGraph } = deps;
  const { seats } = seatsGraph;
  const readDeclaration = createDeclarationReader(base.storage.declarations, base.logger);
  const declarations = createDeclarationsService({
    repository: base.storage.declarations,
    seats: createSeatControlBridge({
      seats,
      config,
      files: createExecutableLookup(),
      recovery: base.storage.recovery,
    }),
    clock: base.clock,
    ids: base.ids,
    runningSessions: {
      sessionOf: (seat: SeatName): RunningSession | undefined => transcripts.runningSession(seat),
    },
    harnesses: declaredHarnessesOf(config.harnesses),
    nameMaxBytes: config.seatLimits.nameMaxBytes,
    sessionRegistry: liveSessionRegistryOf(deps),
    logger: base.logger,
    cancelRecovery: (seat: SeatName): void => base.storage.recovery.cancel(seat),
  });
  const { lookup: transcripts, reader } = fleetTranscriptsOf(deps, {
    readDeclaration,
    record: recorderOf(declarations, base.logger),
  });
  const messaging = messagingOf(deps, transcripts);
  const activityRecorder = activityRecorderOf(config);
  if (deps.observer !== undefined) {
    seatsGraph.seatChanges.subscribe(deps.observer.fact);
  }
  const status = statusOf(deps, reader, {
    readDeclaration,
    readings: {
      noted(seat: SeatName, reading: Parameters<StatusReadingsPort["noted"]>[1]): void {
        activityRecorder.noted(seat, reading);
        // Activity reaches scoped subscribers only for an established generation: a record without a
        // live pid (a pending pipe launch, a failed or settled generation) is no evidence of work.
        const summary = seatsGraph.seats.summary(seat);
        if (summary !== undefined && summary.pid !== undefined && !summary.hasExited) {
          if (reading.state === "unknown") {
            seatsGraph.events.activityChanged(seat, "working", { assessed: "unknown" });
          } else {
            seatsGraph.events.activityChanged(seat, reading.state);
          }
        }
        deps.observer?.noted(seat, reading);
        deps.onActivityReading?.(seat, reading);
      },
    },
  });
  return {
    declarations,
    managed: deps.managed,
    messaging,
    status,
    sessions: transcripts,
    transcripts,
    seatSessions: seatSessionsOf(deps, transcripts),
    renamed: deps.observer?.renamed,
    activityRecorder,
  };
}
