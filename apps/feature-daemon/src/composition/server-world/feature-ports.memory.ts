import { createHostFactsMemory } from "@seatd/host/host-facts.memory";
import type { HostFacts } from "@seatd/host/host-facts.port";
import type { ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { DaemonBuilds } from "@seatd/protocol/verb-builds";
import { groupCapCeilingsOf } from "#composition/cap-ceilings.ts";
import { activityHistoryOf } from "#composition/daemon-activity-history.ts";
import { createDaemonSlot, type DaemonSlot } from "#composition/daemon-base.ts";
import { buildGroups } from "#composition/daemon-groups.ts";
import { buildUsage } from "#composition/daemon-usage.ts";
import { type FeaturePortsParts, featurePortsOf } from "#composition/server-bridges.ts";
import { workspaceServiceOf } from "#composition/workspaces.ts";
import type { AccessService } from "#features/access/access.service.ts";
import type { ClientTokenRepositoryMemory } from "#features/access/client-token.repository.memory.ts";
import type { DaemonService } from "#features/daemon/daemon.service.ts";
import type { DeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import type { DeclarationsService } from "#features/declarations/declarations.service.ts";
import type { RunningSessionMemory } from "#features/declarations/running-session.memory.ts";
import type { EventService } from "#features/events/events.service.ts";
import { createGroupContainmentMemory } from "#features/groups/group-containment.memory.ts";
import type { GroupsService } from "#features/groups/groups.service.ts";
import type { HarnessProfilesCheck, ProfilesCheck } from "#features/harnesses/harness-profiles-check.port.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type { MessagingService } from "#features/messaging/messaging.service.ts";
import type { TranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import type { TurnInboxRepository } from "#features/messaging/turn-inbox.repository.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { EpisodeExtensions } from "#features/seats/episode-extensions.port.ts";
import { createFirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { StatusService } from "#features/status/status.service.ts";
import type { StatusTranscriptMemory } from "#features/status/status-transcript.memory.ts";
import type { SubmitService } from "#features/submit/submit.service.ts";
import { createScopeUsageMemory } from "#features/usage/scope-usage.memory.ts";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import type { WorkspacesService } from "#features/workspaces/workspaces.service.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { MemoryLogger } from "#kernel/logger.memory.ts";
import type { ManualClock } from "#kernel/manual-clock.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { FeaturePorts, VerbExtensionFactory } from "#server/feature-ports.port.ts";
import { createMemoryCore, type MemoryCore } from "./memory-core.memory.ts";
import { createMemoryDaemon, type MemoryDaemonEdges } from "./memory-daemon.memory.ts";
import { createMemoryDoubles, type MemoryDoubles } from "./memory-doubles.memory.ts";
import { createMemoryDriving, type MemoryDriving } from "./memory-driving.memory.ts";
import type { MemoryEngines } from "./memory-engines.memory.ts";
import { createMemoryFleet, type MemoryFleet } from "./memory-fleet.memory.ts";
import type { MemoryJournal } from "./memory-journal.memory.ts";
import type { MemoryLauncher } from "./memory-launcher.memory.ts";
import type { MemoryScopes } from "./memory-scopes.memory.ts";

/** A root with no profiles file: a reload would take it, adding nothing. */
const NO_PROFILES_FILE: HarnessProfilesCheck = {
  path: "/memory/harness-profiles.json",
  check: (): Promise<ProfilesCheck> => Promise.resolve({ kind: "usable", providers: [], warnings: [] }),
};

/*
 * The server's test world: every feature service the daemon runs, real, wired through the bridges
 * the composition root itself writes between features (`seat-bridges.ts`, `fleet-bridges.ts`,
 * `seat-control-bridge.ts`, `server-bridges.ts`, `daemon-access.ts`), over the in-memory doubles
 * that stand where the daemon meets the machine. No bridge is written again here. Only the edges
 * are fakes: the PTY (the launcher and its processes), the containment (the scopes), the screen library
 * (the engine), the disk (the repositories, the journal, the transcripts), the machine's files, the
 * service manager, and the clock.
 *
 * The doubles are built in `memory-doubles.memory.ts`, the core services in `memory-core.memory.ts`,
 * the fleet in `memory-fleet.memory.ts`, the daemon in `memory-daemon.memory.ts`, and the calls that
 * drive the world in `memory-driving.memory.ts`.
 */

/** Groups kept in memory, with no ceiling on a group's limits and the default weight its most. */
function memoryGroups(seats: SeatService): GroupsService {
  return buildGroups({
    config: {
      groupCapCeilings: groupCapCeilingsOf({}, { hostMemoryBytes: undefined }),
    },
    seats,
    containment: createGroupContainmentMemory(),
  });
}

/**
 * What the reading verbs answer from in memory, built as the root builds them: each seat's scope use, none of it
 * laid, and the fleet's activity record, which status feeds and no sweep runs over.
 */
function memoryReadings(
  seats: SeatService,
  options: { readonly fleet: MemoryFleet; readonly clock: Clock },
): Pick<FeaturePortsParts, "usage" | "activityHistory"> {
  const { fleet } = options;
  return {
    usage: buildUsage({ seats, scopes: createScopeUsageMemory() }),
    activityHistory: activityHistoryOf(
      { recorder: fleet.activityRecorder, seats, status: fleet.status },
      options.clock,
    ),
  };
}

/** The workspaces over a fresh memory repository, as the root builds them. */
function memoryWorkspaces(doubles: MemoryDoubles, core: MemoryCore, fleet: MemoryFleet): WorkspacesService {
  return workspaceServiceOf({
    repository: createWorkspaceRepositoryMemory(),
    ids: doubles.ids,
    seats: core.seats,
    declarations: fleet.declarations,
  });
}

/** What the fleet takes of a test's options: the daemon's slot, the claim cache bound and the name bound. */
function fleetOptionsOf(
  slot: DaemonSlot,
  options: MemoryFeaturesOptions | undefined,
): Parameters<typeof createMemoryFleet>[2] {
  return {
    daemon: slot,
    maxClaimKeys: options?.maxClaimKeys,
    nameMaxBytes: options?.nameMaxBytes,
    statusActivity: options?.statusActivity,
  };
}

/** The turn inbox's parts a test gave: its store, an empty one by default, and the socket paths when given. */
function inboxPartsOf(
  options: MemoryFeaturesOptions | undefined,
): Pick<FeaturePortsParts, "turnInbox" | "inboxOf"> {
  const turnInbox = options?.turnInbox ?? createTurnInboxRepositoryMemory();
  const inboxOf = options?.inboxOf;
  if (inboxOf === undefined) {
    return { turnInbox };
  }
  return { turnInbox, inboxOf };
}

/** The clock the ports keep time by, and the machine a test gave: one that says nothing of itself by default. */
function hostPartsOf(
  options: MemoryFeaturesOptions | undefined,
  clock: Clock,
): Pick<FeaturePortsParts, "clock" | "machine"> {
  return { clock, machine: options?.machine ?? createHostFactsMemory() };
}

/** A daemon run from source, with no holder: what a memory world's `builds` answers unless a test gives builds. */
const SOURCE_BUILDS: DaemonBuilds = { daemon: { kind: "source", bun: "1.4.5" }, holder: undefined };

export interface MemoryFeaturesOptions {
  readonly clock?: ManualClock;
  /** The host's processes, on which each seat's leader runs as a life of its pid; absent, no leader's life is read. */
  readonly lives?: ProcessSignalsMemory;
  /** The daemon's own pid as the seats know it, for a world where a seat's leader is the daemon itself. */
  readonly daemonPid?: number;
  /** The machine's facts, whose available memory `waitMemory` waits on; absent, a machine that gives none. */
  readonly machine?: HostFacts;
  /** The builds `builds` answers; absent, a daemon run from source with no holder. */
  readonly builds?: DaemonBuilds;
  /** Seats run in capped scopes, so a kill waits on the scope stop until the test ends the process. */
  readonly isCapping?: boolean;
  /** The memory activity double to read seats with, as the root status does; absent, this world observes no activity. */
  readonly statusActivity?: boolean | undefined;
  readonly maxSeats?: number;
  /** The longest name a new seat may have under the world's root, as its inbox socket allows; absent, 64 bytes. */
  readonly nameMaxBytes?: number;
  /** The socket the daemon takes when `runDaemon` boots it. */
  readonly socketPath?: string;
  /** The local harness is installed on the machine, so a declared local seat can start. */
  readonly hasLocalHarness?: boolean;
  /**
   * The harness profiles configuration adds, as the JSON `SEATD_HARNESS_PROFILES` carries
   * (16-provider-profiles.md section 3), each one's executable installed in `/usr/bin`. Absent, only
   * the built-in profiles exist.
   */
  readonly harnessProfiles?: string;
  /** The daemon's verdict on a profiles file, which `harnessProfilesCheck` answers; absent, a root with none. */
  readonly profilesCheck?: HarnessProfilesCheck;
  /** The edges the daemon meets beside the features, for a test that drives its lifecycle. */
  readonly daemonEdges?: MemoryDaemonEdges;
  /** The outbox on disk, as an earlier daemon left it. By default an empty memory outbox. */
  readonly outbox?: DeliveryRepository;
  /** The transcript files the seats' agents write, as an earlier daemon's seats left them. */
  readonly messageTranscripts?: TranscriptEdgeMemory;
  /** The machine's randomness, which a daemon that restarts on the same machine keeps drawing from. */
  readonly ids?: IdSource;
  /** How many transcript claim keys the messaging service caches. By default the root's bound. */
  readonly maxClaimKeys?: number;
  /** The client roles configured, as `SEATD_ROLES` names them. By default none. */
  readonly roles?: readonly string[];
  /** The extensions the server runs, each built over the feature services and serving its own verbs. By default none. */
  readonly extensions?: readonly VerbExtensionFactory[];
  /** What each opened episode adds to the spawn reply. By default no field. */
  readonly episodeExtensions?: EpisodeExtensions;
  /** The turn inbox's store, which `inboxStatus` reads. By default an empty one. */
  readonly turnInbox?: TurnInboxRepository;
  /** Where a seat's turn-inbox socket is. By default no seat has one. */
  inboxOf?(name: SeatName): string | undefined;
}

export interface MemoryFeatures extends MemoryDriving {
  /** The ports the server takes, as the root hands them over. */
  readonly ports: FeaturePorts;
  readonly clock: ManualClock;
  readonly logger: MemoryLogger;
  readonly access: AccessService;
  readonly seats: SeatService;
  readonly screens: ScreenService;
  readonly events: EventService;
  readonly submit: SubmitService;
  readonly declarations: DeclarationsService;
  readonly messaging: MessagingService;
  readonly status: StatusService;
  readonly daemon: DaemonService;
  // ── the edges ──
  readonly launcher: MemoryLauncher;
  readonly scopes: MemoryScopes;
  readonly engines: MemoryEngines;
  readonly journal: MemoryJournal;
  readonly episodes: EpisodeRepository;
  /** The declarations on disk, as a previous daemon or a hand edit left them. */
  readonly declarationRows: DeclarationRepositoryMemory;
  /** The outbox on disk. */
  readonly deliveries: DeliveryRepository;
  /** The transcript files the seats' agents write, which messaging reads to confirm a delivery. */
  readonly messageTranscripts: TranscriptEdgeMemory;
  /** The newest assistant text each seat's transcript holds, as status reads it. */
  readonly transcripts: StatusTranscriptMemory;
  /** The harness sessions live seats run, as their transcript files show them. */
  readonly runningSessions: RunningSessionMemory;
  /** The host's and each role's token file. */
  readonly clientTokens: ClientTokenRepositoryMemory;
}

export function createMemoryFeatures(options?: MemoryFeaturesOptions): MemoryFeatures {
  const doubles = createMemoryDoubles(options);
  const core = createMemoryCore(doubles, options);
  const slot = createDaemonSlot();
  const fleet = createMemoryFleet(doubles, core, fleetOptionsOf(slot, options));
  const world = createMemoryDaemon(doubles, core, {
    edges: options?.daemonEdges,
    socketPath: options?.socketPath,
  });
  slot.service = world.daemon;
  const ports = featurePortsOf({
    harnesses: doubles.harnesses,
    workspaces: memoryWorkspaces(doubles, core, fleet),
    access: core.access,
    revocation: core.revocation,
    journal: doubles.journal,
    seatsGraph: core,
    fleet,
    groups: memoryGroups(core.seats),
    ...memoryReadings(core.seats, { fleet, clock: doubles.clock }),
    daemon: slot,
    ...hostPartsOf(options, doubles.clock),
    firstLaunchBypass: createFirstLaunchBypass({ clock: doubles.clock, logger: doubles.logger }),
    harnessProfiles: options?.profilesCheck ?? NO_PROFILES_FILE,
    extensionVerbs: options?.extensions ?? [],
    ...inboxPartsOf(options),
    builds: (): DaemonBuilds => options?.builds ?? SOURCE_BUILDS,
  });
  return {
    ports,
    clock: doubles.clock,
    logger: doubles.logger,
    access: core.access,
    seats: core.seats,
    screens: core.screens,
    events: core.events,
    submit: core.submit,
    declarations: fleet.declarations,
    messaging: fleet.messaging,
    status: fleet.status,
    daemon: world.daemon,
    launcher: doubles.launcher,
    scopes: doubles.scopes,
    engines: doubles.engines,
    journal: doubles.journal,
    episodes: doubles.episodes,
    declarationRows: doubles.declarationRows,
    deliveries: doubles.deliveries,
    messageTranscripts: doubles.messageTranscripts,
    transcripts: doubles.transcripts,
    runningSessions: doubles.runningSessions,
    clientTokens: doubles.clientTokens,
    ...createMemoryDriving({ doubles, core, daemon: world.daemon, run: world.run }),
  };
}

export type { MemoryDaemonEdges } from "./memory-daemon.memory.ts";
