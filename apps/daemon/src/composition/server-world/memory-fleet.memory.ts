import { activityRecorderOf } from "#composition/daemon-activity-history.ts";
import { type DaemonSlot, isDaemonReady } from "#composition/daemon-base.ts";
import {
  createDeclarationReader,
  createStatusDeclarationsBridge,
  createStatusEpisodesBridge,
  createStatusProcessBridge,
  createStatusScreenBridge,
  declaredHarnessesOf,
} from "#composition/fleet-bridges.ts";
import { createMessagingSubmitBridge } from "#composition/messaging-submit-bridge.ts";
import { createSeatControlBridge } from "#composition/seat-control-bridge.ts";
import type { ActivityRecorder } from "#features/activity-history/activity-recorder.service.ts";
import {
  createDeclarationsService,
  type DeclarationsService,
} from "#features/declarations/declarations.service.ts";
import { DEFAULT_MAX_CLAIM_KEYS } from "#features/messaging/delivery.policy.ts";
import { createMessagingService, type MessagingService } from "#features/messaging/messaging.service.ts";
import type { TranscriptPort } from "#features/messaging/transcript.port.ts";
import { createStatusService, type StatusService } from "#features/status/status.service.ts";
import { createStatusActivityMemory } from "#features/status/status-activity.memory.ts";
import type { StatusActivityPort } from "#features/status/status-activity.port.ts";
import type { MemoryCore } from "./memory-core.memory.ts";
import type { MemoryDoubles } from "./memory-doubles.memory.ts";

/** What the fleet is wired to beyond the core: the slot the daemon fills, and the claim cache bound. */
interface MemoryFleetOptions {
  readonly daemon: DaemonSlot;
  readonly maxClaimKeys: number | undefined;
  /** The longest name a new seat may have under the world's root; absent, 64 bytes. */
  readonly nameMaxBytes: number | undefined;
  /**
   * The memory activity double to read the seats with, as the root's status does; absent, the world's
   * status reports no activity evidence, as this double always has none.
   */
  readonly statusActivity?: boolean | undefined;
}

/**
 * Declarations start a seat through the root's seat control bridge. The running sessions are the transcript lookup's
 * answer, which the world keeps as a double, and no process outside the world holds a session.
 */
function createMemoryDeclarations(
  doubles: MemoryDoubles,
  core: MemoryCore,
  nameMaxBytes: number | undefined,
): DeclarationsService {
  const { harnesses } = doubles;
  return createDeclarationsService({
    repository: doubles.declarationRows,
    seats: createSeatControlBridge({
      seats: core.seats,
      config: { harnesses, trustSettings: doubles.trustSettings, seatEnv: doubles.seatEnv },
    }),
    clock: doubles.clock,
    ids: doubles.ids,
    runningSessions: doubles.runningSessions,
    harnesses: declaredHarnessesOf(harnesses),
    sessionRegistry: { holderOf: (): undefined => undefined },
    logger: doubles.logger,
    nameMaxBytes,
  });
}

/** Messaging confirms against the transcript files the world keeps as a double. */
function createMemoryMessaging(
  doubles: MemoryDoubles,
  core: MemoryCore,
  wiring: MemoryFleetOptions,
): MessagingService {
  const { seats, screens, submit } = core;
  return createMessagingService({
    watchInput: () => (): void => undefined,
    repository: doubles.deliveries,
    ids: doubles.ids,
    clock: doubles.clock,
    logger: doubles.logger,
    submit: createMessagingSubmitBridge({
      seats,
      screens,
      submit,
      harnessOf: core.harnessOf,
      isDaemonReady: (): boolean => isDaemonReady(wiring.daemon),
    }),
    transcripts: doubles.messageTranscripts,
    seatInput: core.seatInput,
    maxClaimKeys: wiring.maxClaimKeys ?? DEFAULT_MAX_CLAIM_KEYS,
  });
}

/**
 * Status over the core, reading the newest assistant text from the transcript the world keeps as a double, keeping
 * its readings by the world's clock and handing each one it makes to the activity record, as the root's status does.
 */
function createMemoryStatus(
  doubles: MemoryDoubles,
  core: MemoryCore,
  activityRecorder: ActivityRecorder,
  statusActivity: boolean | undefined,
): StatusService {
  let activity: StatusActivityPort | undefined;
  if (statusActivity === true) {
    activity = createStatusActivityMemory(doubles.clock);
  }
  return createStatusService({
    process: createStatusProcessBridge(core.seats),
    screen: createStatusScreenBridge(core.screens),
    episodes: createStatusEpisodesBridge(doubles.episodes),
    declarations: createStatusDeclarationsBridge(
      createDeclarationReader(doubles.declarationRows, doubles.logger),
    ),
    transcript: doubles.transcripts,
    activity,
    readings: {
      noted(
        seat: Parameters<ActivityRecorder["noted"]>[0],
        reading: Parameters<ActivityRecorder["noted"]>[1],
      ): void {
        activityRecorder.noted(seat, reading);
        // Activity reaches scoped subscribers only for an established generation: a record without a
        // live pid (a pending pipe launch, a failed or settled generation) is no evidence of work.
        const summary = core.seats.summary(seat);
        if (summary !== undefined && summary.pid !== undefined && !summary.hasExited) {
          if (reading.state === "unknown") {
            core.events.activityChanged(seat, "working", { assessed: "unknown" });
          } else {
            core.events.activityChanged(seat, reading.state);
          }
        }
      },
    },
    clock: doubles.clock,
  });
}

/** The fleet services: declarations, messaging and status, over the core, and the activity record. */
export interface MemoryFleet {
  readonly declarations: DeclarationsService;
  readonly messaging: MessagingService;
  readonly status: StatusService;
  /** Each seat's record of the activity status reports, which status feeds with every reading it makes. */
  readonly activityRecorder: ActivityRecorder;
  /** Where each seat's transcript is: the messaging double's files, which a pipe seat's inbox reads. */
  readonly transcripts: Pick<TranscriptPort, "locate">;
}

/** The fleet, wired through the root's own bridges (`fleet-bridges.ts`, `seat-control-bridge.ts`). */
export function createMemoryFleet(
  doubles: MemoryDoubles,
  core: MemoryCore,
  options: MemoryFleetOptions,
): MemoryFleet {
  const declarations = createMemoryDeclarations(doubles, core, options.nameMaxBytes);
  const messaging = createMemoryMessaging(doubles, core, options);
  const activityRecorder = activityRecorderOf({ activityHistoryEntries: undefined });
  const status = createMemoryStatus(doubles, core, activityRecorder, options.statusActivity);
  return { declarations, messaging, status, activityRecorder, transcripts: doubles.messageTranscripts };
}
