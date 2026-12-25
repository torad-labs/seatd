import type { HostFacts } from "@seatd/host/host-facts.port";
import type { DaemonBuilds } from "@seatd/protocol/verb-builds";
import type { AccessService } from "#features/access/access.service.ts";
import type { ActivityHistoryService } from "#features/activity-history/activity-history.service.ts";
import { createChannelService } from "#features/channels/channels.service.ts";
import type { DaemonServiceDeps } from "#features/daemon/daemon.service.ts";
import type { HostTokenWriter } from "#features/daemon/host-token.port.ts";
import type { DrainedSeats, SeatFleet } from "#features/daemon/seat-fleet.port.ts";
import type { GroupsService } from "#features/groups/groups.service.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import type { HarnessProfilesCheck } from "#features/harnesses/harness-profiles-check.port.ts";
import { createHostMemoryService } from "#features/host-memory/host-memory.service.ts";
import type { TurnInboxRepository } from "#features/messaging/turn-inbox.repository.ts";
import type { SeatRenaming } from "#features/names/seat-renaming.port.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type {
  NoScreen,
  RawPaintState,
  ScreenActivity,
  ScreenCapture,
  ScreenPaintOptions,
  ScreenText,
  SnapshotRow,
  ViewportPaint,
} from "#features/screen/screen.types.ts";
import type { FirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { AdoptedSeat } from "#features/seats/seat-adoption.service.ts";
import { createSessionResolver } from "#features/sessions/session-resolve.service.ts";
import type { SeatUsageService } from "#features/usage/seat-usage.service.ts";
import type { WorkspacesService } from "#features/workspaces/workspaces.service.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createServerAttribution } from "#server/attribution.service.ts";
import type {
  FeaturePorts,
  FeatureServices,
  ServerDaemon,
  ServerDeclarations,
  ServerKnownSeats,
  ServerSeats,
  VerbExtensionFactory,
} from "#server/feature-ports.port.ts";
import type { ServerScreens } from "#server/server-screens.port.ts";
import { createServerAccess, type RevocationPost } from "./daemon-access.ts";
import type { DaemonSlot } from "./daemon-base.ts";
import { verbHandlersOf } from "./daemon-blocks.ts";
import type { FleetGraph } from "./daemon-fleet.ts";
import type { SeatsGraph } from "./daemon-seats.ts";
import type { ResumeDrained } from "./drained-seats.ts";
import { createServerSubmit } from "./pipe-turn-submit.ts";
import { createScreenStateClassifier } from "./screen-state-bridge.ts";
import { type SeatDoneParts, seatDoneOf } from "./seat-done.ts";
import { submitsMovingWork } from "./seat-done-submits.ts";
import type { SeatProcessLog } from "./seat-process-log.ts";
import { sessionResolveSeatsOf } from "./session-resolve-bridge.ts";

/*
 * The bridges the root writes between the features and the server and daemon above them. The root
 * builds the server and the daemon from them (`daemon-wiring.ts`), and the server's test world builds
 * its own from the same ones, over its doubles (`server-world/feature-ports.memory.ts`).
 */

function createServerScreens(screens: ScreenService): ServerScreens {
  return {
    inputModes: (seat: SeatName): string | undefined => screens.inputModes(seat),
    rawPaintState: (seat: SeatName): RawPaintState | undefined => screens.rawPaintState(seat),
    sizeOf: (seat: SeatName): GridSize | undefined => screens.sizeOf(seat),
    capture: (seat: SeatName, lines: number): Result<ScreenCapture, NoScreen> => screens.capture(seat, lines),
    readFrame: (seat: SeatName): Result<ScreenText, NoScreen> => screens.readFrame(seat),
    readCells: (seat: SeatName): Result<readonly SnapshotRow[], NoScreen> => screens.readCells(seat),
    paint: (
      seat: SeatName,
      viewport: GridSize,
      options?: ScreenPaintOptions,
    ): Result<ViewportPaint, NoScreen> => screens.paint(seat, viewport, options),
    watchRevision: (seat: SeatName, onRevision: (revision: number) => void): (() => void) =>
      screens.watchRevision(seat, onRevision),
    activityOf: (seat: SeatName): ScreenActivity | undefined => screens.activityOf(seat),
  };
}

/** The daemon as the server asks of it, through the slot the daemon fills once it is built. */
function createServerDaemon(slot: DaemonSlot): ServerDaemon {
  return {
    isQuiesced: (): boolean => slot.service !== undefined && slot.service.state().kind === "quiesced",
    quiesce: (): ReturnType<ServerDaemon["quiesce"]> => {
      if (slot.service === undefined) {
        // Unreachable once the root exists: the daemon fills the slot before any connection
        // can call. The refusal names the state the daemon would report if it had started.
        return Promise.resolve(err({ state: "booting" as const }));
      }
      return slot.service.quiesce();
    },
  };
}

function createServerSeats(
  seats: SeatService,
  told: Pick<FeaturePortsParts, "cancelRecovery" | "fleet">,
): ServerSeats {
  return {
    ...seats,
    awaitSpawns: (seat: SeatName): Promise<boolean> => {
      told.cancelRecovery?.(seat);
      return seats.awaitSpawns(seat);
    },
    kill: (seat: SeatName, episodeLabel?: string): ReturnType<ServerSeats["kill"]> => {
      if (episodeLabel !== undefined && seats.liveEpisode(seat)?.label !== episodeLabel) {
        return seats.kill(seat, episodeLabel);
      }
      told.cancelRecovery?.(seat);
      // Unlike `cancelRecovery`, not told of a wait for a spawn: a launcher that says it has started waits for its own.
      told.fleet.managed?.stopped({ seat, label: episodeLabel });
      return seats.kill(seat, episodeLabel);
    },
  };
}

/**
 * A seat the daemon knows: one it tracks (live or exited) or one that has a declaration. A declaration
 * the store reports as damaged still counts: the seat is declared, and the damage is the declarations
 * service's to name when a verb needs the row.
 */
function createKnownSeats(seats: ServerSeats, declarations: ServerDeclarations): ServerKnownSeats {
  return {
    isKnown: (seat: SeatName): boolean => {
      if (seats.list().some((row) => row.seat === seat)) {
        return true;
      }
      const declaration = declarations.get(seat);
      return declaration.ok || declaration.error.kind !== "unknownSeat";
    },
  };
}

/** The inbox path lookup as the services carry it, or nothing when this daemon has none. */
function inboxPortOf(
  inboxOf: ((name: SeatName) => string | undefined) | undefined,
): Pick<FeatureServices, "inboxOf"> {
  if (inboxOf === undefined) {
    return {};
  }
  return { inboxOf };
}

/** What the server's ports are made of: access and its revocations, the features, and the daemon's slot. */
export interface FeaturePortsParts {
  readonly workspaces: WorkspacesService;
  readonly access: AccessService;
  readonly revocation: RevocationPost;
  /** The journal the server's attribution writes to. */
  readonly journal: JournalRepository;
  readonly seatsGraph: Pick<
    SeatsGraph,
    "seats" | "seatInput" | "screens" | "submit" | "draftSubmit" | "events" | "seatChanges" | "harnessOf"
  >;
  readonly harnesses: HarnessCatalog;
  readonly fleet: FleetGraph;
  /** Seat groups' slices, which `groupSet` and `groupStatus` reach. */
  readonly groups: GroupsService;
  /** The sessions whose first matching launch runs in bypass, which `bypassOnFirstLaunch` records (32-pipe-seats.md). */
  readonly firstLaunchBypass: FirstLaunchBypass;
  /** The daemon's verdict on its profiles file, which `harnessProfilesCheck` answers. */
  readonly harnessProfiles: HarnessProfilesCheck;
  /** What each seat's own scope uses, which `seatUsage` reads. */
  readonly usage: SeatUsageService;
  /** Each seat's record of activity, which `activityHistory` reads. */
  readonly activityHistory: ActivityHistoryService;
  readonly daemon: DaemonSlot;
  /** The daemon's clock, which the named channels' deadlines and the reads of the host's memory run on. */
  readonly clock: Clock;
  /** The machine's facts, whose available memory `waitMemory` waits on. */
  readonly machine: HostFacts;
  /** The extensions the daemon runs, each built here over the services the blocks are built over. */
  readonly extensionVerbs: readonly VerbExtensionFactory[];
  cancelRecovery?(seat: SeatName): void;
  /** Seat renames and what follows a seat's name (33-session-names.md); absent, `seatRename` refuses. */
  readonly names?: SeatRenaming | undefined;
  /** Where a seat's turn-inbox socket is, which `list` and `seatInfo` show; absent, no reply has the field. */
  inboxOf?(name: SeatName): string | undefined;
  /** The turn inbox's messages, which `inboxStatus` reads. */
  readonly turnInbox: Pick<TurnInboxRepository, "find">;
  /** What a seat's own Done is kept in and reads; absent, `done` and `result` refuse. */
  readonly done?: SeatDoneParts | undefined;
  /** This daemon's build and its holder's, which `builds` answers. */
  builds(): DaemonBuilds;
}

/** The ports the server takes: every feature as the server asks of it, and the record of verbs its blocks build. */
export function featurePortsOf(parts: FeaturePortsParts): FeaturePorts {
  const { seatsGraph, fleet } = parts;
  const seats = createServerSeats(seatsGraph.seats, parts);
  const submits = { submit: createServerSubmit(seatsGraph), draftSubmit: seatsGraph.draftSubmit };
  const gated = seatDoneOf(parts.done, { seats, messaging: fleet.messaging, clock: parts.clock });
  const services: FeatureServices = {
    names: parts.names,
    workspaces: parts.workspaces,
    access: createServerAccess(parts.access, parts.revocation),
    seats,
    screens: createServerScreens(seatsGraph.screens),
    screenStates: createScreenStateClassifier({
      harnesses: parts.harnesses,
      harnessOf: seatsGraph.harnessOf,
    }),
    seatChanges: {
      watch: seatsGraph.seatChanges.watch,
      hasCommittedRun: seatsGraph.seatChanges.hasCommittedRun,
    },
    ...submitsMovingWork({ results: parts.done?.results, seats }, submits),
    events: seatsGraph.events,
    daemon: createServerDaemon(parts.daemon),
    attribution: createServerAttribution({ journal: parts.journal }),
    declarations: fleet.declarations,
    ...(fleet.managed !== undefined && { managedMessage: fleet.managed.message }),
    ...gated,
    status: fleet.status,
    sessions: fleet.sessions,
    knownSeats: createKnownSeats(seatsGraph.seats, fleet.declarations),
    channels: createChannelService({ clock: parts.clock }),
    hostMemory: createHostMemoryService({ memory: parts.machine, clock: parts.clock }),
    groups: parts.groups,
    firstLaunchBypass: parts.firstLaunchBypass,
    harnessProfiles: parts.harnessProfiles,
    usage: parts.usage,
    activityHistory: parts.activityHistory,
    ...inboxPortOf(parts.inboxOf),
    sessionResolve: createSessionResolver(
      sessionResolveSeatsOf({ seats, sessions: fleet.sessions, ...inboxPortOf(parts.inboxOf) }),
    ),
    turnInbox: parts.turnInbox,
    builds: parts.builds,
  };
  return {
    ...services,
    verbs: verbHandlersOf(services),
    extensions: parts.extensionVerbs.map((createExtension) => createExtension(services)),
  };
}

/** The daemon writes the host token by publishing the clients' tokens through access. */
export function hostTokenOf(access: AccessService): HostTokenWriter {
  return {
    write: (): ReturnType<HostTokenWriter["write"]> => {
      const published = access.publishClientTokens();
      if (published.ok) {
        return ok(undefined);
      }
      return err({ reason: `${published.error.path}: ${published.error.reason}` });
    },
  };
}

/**
 * What the daemon's view of the seats is built from: the seat service, the log of its processes, and the
 * resume of the seats the previous run's stop ended.
 */
export interface DaemonSeatsDeps {
  readonly seats: SeatService;
  readonly seatProcesses: Pick<SeatProcessLog, "adopted">;
  readonly resumeDrained: ResumeDrained;
  /** Finishes each run taken over whose Done was recorded before its stop was issued. */
  finishDone?(adopted: readonly AdoptedSeat[]): void;
}

/**
 * The seats as the daemon runs them. The seats it takes over from the terminal holder at its start join
 * the seat process log, so a rollout found from one of their starts is matched to them as to this run's own.
 */
export function daemonSeatsOf(
  deps: DaemonSeatsDeps,
): Pick<DaemonServiceDeps, "fleet" | "foreignScopes" | "emergency"> {
  const { seats, seatProcesses, resumeDrained } = deps;
  const fleet: SeatFleet = {
    prepareRecovery: (drained: DrainedSeats | undefined): void => resumeDrained.prepare?.(drained),
    resumePending: (drained: DrainedSeats | undefined): Promise<void> => {
      if (resumeDrained.pending !== undefined) {
        return resumeDrained.pending();
      }
      if (drained !== undefined) {
        return resumeDrained(drained);
      }
      return Promise.resolve();
    },
    takeOver: async (): Promise<void> => {
      const adopted = await seats.takeOver();
      seatProcesses.adopted(adopted);
      deps.finishDone?.(adopted);
      await seats.isolation?.recover();
    },
    recoverOpenEpisodes: (options: { isPreviousRunGraceful: boolean }): number =>
      seats.recoverOpenEpisodes(options),
    liveCount: (): number => seats.liveCount(),
    drain: (options: {
      deadlineMs: number;
      shouldEndSeats: boolean;
    }): Promise<{ readonly unsettled: number }> => {
      seats.isolation?.beginDrain();
      return seats.drain(options).then(async (result) => {
        await seats.isolation?.drain();
        return result;
      });
    },
    resumeDrained: (drained: DrainedSeats): Promise<void> => resumeDrained(drained),
  };
  return {
    fleet,
    foreignScopes: { scan: (): Promise<void> => seats.scanForeignScopes() },
    emergency: seats,
  };
}
