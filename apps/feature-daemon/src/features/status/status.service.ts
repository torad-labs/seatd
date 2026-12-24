import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createReadingCache } from "./reading-cache.service.ts";
import type {
  ListedActivity,
  StatusActivityState,
  StatusAssistantSnapshot,
  StatusEpisodeSnapshot,
  StatusFailure,
  StatusResult,
  StatusScreenSnapshot,
  StoredDeclaration,
} from "./status.types.ts";
import type { StatusActivityPort } from "./status-activity.port.ts";
import type { StatusDeclarationsPort } from "./status-declarations.port.ts";
import type { StatusEpisodesPort } from "./status-episodes.port.ts";
import type { StatusProcessPort } from "./status-process.port.ts";
import type { StatusReadingsPort } from "./status-readings.port.ts";
import type { StatusScreenPort } from "./status-screen.port.ts";
import {
  asNow,
  executionOf,
  readActivity,
  readAssistant,
  readListActivity,
  reportedOf,
  type StatusReadings,
} from "./status-seat-readings.service.ts";
import type { StatusTranscriptPort } from "./status-transcript.port.ts";

interface Reading<Value, Source> {
  readonly value: Value | undefined;
  readonly source: Source;
}

function readScreen(
  screen: StatusScreenPort,
  seat: SeatName,
): Reading<StatusScreenSnapshot, StatusResult["screenSource"]> {
  const hashResult = screen.readHash(seat);
  if (hashResult.ok) {
    return { value: { hash: hashResult.value, isIncomplete: screen.isIncomplete(seat) }, source: "screen" };
  }
  return { value: undefined, source: "none" };
}

function readEpisode(
  episodes: StatusEpisodesPort,
  seat: SeatName,
): Reading<StatusEpisodeSnapshot, StatusResult["episodeSource"]> {
  const episodeSnapshot = episodes.openFor(seat);
  if (episodeSnapshot === undefined) {
    return { value: undefined, source: "none" };
  }
  return { value: { label: episodeSnapshot.label, startedAt: episodeSnapshot.startedAt }, source: "episode" };
}

// A damaged row is not shown, and its source says it is there, so it never reads as a seat that had none.
function readDeclaration(
  declarations: StatusDeclarationsPort,
  seat: SeatName,
): Reading<StoredDeclaration, StatusResult["declarationSource"]> {
  const declarationRead = declarations.read(seat);
  if (declarationRead.kind === "declared") {
    return { value: declarationRead.declaration, source: "declaration" };
  }
  if (declarationRead.kind === "damaged") {
    return { value: undefined, source: "damaged" };
  }
  return { value: undefined, source: "none" };
}

function trimmedOrUndefined(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return trimmed;
}

function lastAssistantOf(
  transcriptText: string | undefined,
  screen: StatusScreenPort,
  seat: SeatName,
): StatusAssistantSnapshot {
  const text = trimmedOrUndefined(transcriptText);
  if (text !== undefined) {
    return { text, source: "transcript" };
  }
  const screenLine = trimmedOrUndefined(screen.lastLine(seat));
  if (screenLine !== undefined) {
    return { text: screenLine, source: "screen" };
  }
  return { text: `No status available for ${seat}.`, source: "none" };
}

async function readSeatStatus(
  deps: StatusServiceDeps,
  kept: StatusReadings,
  seat: SeatName,
): Promise<Result<StatusResult, StatusFailure>> {
  const current = deps.process.describe(seat);
  if (current === undefined) {
    return err({ kind: "unknownSeat", seat });
  }
  const [reading, assistant] = await Promise.all([
    readActivity(deps, { seat, kept, isNow: true, current }),
    readAssistant(deps, { seat, kept, current }),
  ]);
  const proc = deps.process.describe(seat);
  if (proc === undefined) {
    return err({ kind: "unknownSeat", seat });
  }
  const { activity } = asNow(reading, proc);
  let transcriptText: string | undefined;
  if (assistant?.execution === executionOf(proc)) {
    transcriptText = assistant.text;
  }
  const episodeResult = readEpisode(deps.episodes, seat);
  const declarationResult = readDeclaration(deps.declarations, seat);
  const screenResult = readScreen(deps.screen, seat);
  return ok({
    ...(activity !== undefined && { activity }),
    seat,
    work: proc.work,
    launch: proc.launch,
    kind: proc.kind,
    isEphemeral: proc.isEphemeral,
    tags: proc.tags,
    process: { pid: proc.pid, hasExited: proc.hasExited, exitCode: proc.exitCode, signal: proc.signal },
    processSource: "process",
    screen: screenResult.value,
    screenSource: screenResult.source,
    episode: episodeResult.value,
    episodeSource: episodeResult.source,
    declaration: declarationResult.value,
    declarationSource: declarationResult.source,
    lastAssistant: lastAssistantOf(transcriptText, deps.screen, seat),
    pressure: deps.process.pressure(seat),
    hasChangedScope: deps.process.hasChangedScope(seat),
  });
}

export interface StatusServiceDeps {
  readonly process: StatusProcessPort;
  readonly screen: StatusScreenPort;
  readonly episodes: StatusEpisodesPort;
  readonly declarations: StatusDeclarationsPort;
  readonly transcript: StatusTranscriptPort;
  readonly activity?: StatusActivityPort | undefined;
  /** Where each activity reading is handed on, for the daemon's record of it. */
  readonly readings?: StatusReadingsPort | undefined;
  /**
   * The clock readings are kept by: status and list answer each seat's kept reading while it is fresh, and wait
   * only so long for a new one.
   */
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
}

export interface StatusService {
  status(seat: SeatName): Promise<Result<StatusResult, StatusFailure>>;
  /**
   * The activity state `status` reports for the seat, read and reported the same way, without the rest of its
   * status: `unknown` only when status has no activity to report, because no evidence was observed, or for no such
   * seat.
   */
  activityStateOf(seat: SeatName): Promise<StatusActivityState>;
  /** The activity state of each seat, in order, as `activityStateOf` reads it: what `list` shows in one call. */
  activityStatesOf(seats: readonly SeatName[]): Promise<StatusActivityState[]>;
  /** The same reading of each seat, with the assessed state beside the reported one: what a `list` row carries. */
  listedActivitiesOf(seats: readonly SeatName[]): Promise<ListedActivity[]>;
}

export function createStatusService(deps: StatusServiceDeps): StatusService {
  const kept: StatusReadings = {
    activity: createReadingCache({ clock: deps.clock, logger: deps.logger }),
    assistant: createReadingCache({ clock: deps.clock, logger: deps.logger }),
  };
  return {
    status: (seat: SeatName): Promise<Result<StatusResult, StatusFailure>> =>
      readSeatStatus(deps, kept, seat),
    activityStateOf: async (seat: SeatName): Promise<StatusActivityState> =>
      reportedOf(
        await readActivity(deps, { seat, kept, isNow: false, current: deps.process.describe(seat) }),
      ),
    activityStatesOf: async (seats: readonly SeatName[]): Promise<StatusActivityState[]> =>
      (await readListActivity(deps, { seats, kept })).map((listed) => listed.reported),
    listedActivitiesOf: (seats: readonly SeatName[]): Promise<ListedActivity[]> =>
      readListActivity(deps, { seats, kept }),
  };
}
