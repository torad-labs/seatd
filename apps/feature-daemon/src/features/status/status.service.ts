import type { Clock } from "#kernel/clock.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createReadingCache, type ReadingCache } from "./reading-cache.service.ts";
import type {
  ListedActivity,
  StatusActivity,
  StatusActivityState,
  StatusAssistantSnapshot,
  StatusEpisodeSnapshot,
  StatusFailure,
  StatusProcessSnapshot,
  StatusResult,
  StatusScreenSnapshot,
  StoredDeclaration,
} from "./status.types.ts";
import { activityOf, reportedStateOf } from "./status-activity.policy.ts";
import type { StatusActivityPort } from "./status-activity.port.ts";
import type { StatusDeclarationsPort } from "./status-declarations.port.ts";
import type { StatusEpisodesPort } from "./status-episodes.port.ts";
import type { StatusProcessPort } from "./status-process.port.ts";
import type { StatusReadingsPort } from "./status-readings.port.ts";
import type { StatusScreenPort } from "./status-screen.port.ts";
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
    return { value: { hash: hashResult.value }, source: "screen" };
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

/** The seat's process as it stood after its activity was read, and that activity when one was observed. */
interface ActivityReading {
  readonly process: StatusProcessSnapshot;
  readonly activity: StatusActivity | undefined;
}

/**
 * Reads the seat's activity between two looks at its process. A process that changed while it was read
 * keeps none of the evidence the old one left, so a new generation is never judged by its predecessor.
 */
async function readActivityNow(
  deps: Pick<StatusServiceDeps, "process" | "activity" | "readings">,
  seat: SeatName,
): Promise<ActivityReading | undefined> {
  const before = deps.process.describe(seat);
  if (before === undefined) {
    return undefined;
  }
  let observation = await deps.activity?.read(seat);
  const processSnapshot = deps.process.describe(seat);
  if (processSnapshot === undefined) {
    return undefined;
  }
  if (observation !== undefined && before.pid !== processSnapshot.pid) {
    observation = {
      ...observation,
      processes: undefined,
      lastOutputAt: undefined,
      patterns: undefined,
      turn: undefined,
      program: undefined,
    };
  }
  if (observation === undefined) {
    return { process: processSnapshot, activity: undefined };
  }
  const activity = activityOf(processSnapshot.hasExited, observation);
  deps.readings?.noted(seat, { state: activity.state, at: activity.observedAt });
  return { process: processSnapshot, activity };
}

/** A reading belongs to one process of the seat, as it stood: running, or exited. */
function versionOf(process: StatusProcessSnapshot): string {
  return `${process.pid ?? ""}:${process.hasExited}`;
}

/** The readings status keeps for each seat's current process. */
interface StatusReadings {
  readonly activity: ReadingCache<ActivityReading | undefined>;
  readonly assistant: ReadingCache<string | undefined>;
}

/** The reading as it stands for the seat's process now: none of a process that has since changed. */
function asNow(reading: ActivityReading | undefined, after: StatusProcessSnapshot): ActivityReading {
  if (reading === undefined || versionOf(reading.process) !== versionOf(after)) {
    return { process: after, activity: undefined };
  }
  return { process: after, activity: reading.activity };
}

/**
 * The seat's activity as status and list report it, from the readings kept for the seat's current process
 * (reading-cache.service.ts): status takes a new one now, and list answers the one kept while it is fresh, so a list
 * asked right after a status answers the reading that status did.
 */
async function readActivity(
  deps: Pick<StatusServiceDeps, "process" | "activity" | "readings">,
  options: { readonly seat: SeatName; readonly kept: StatusReadings; readonly isNow: boolean },
): Promise<ActivityReading | undefined> {
  const { seat, kept, isNow } = options;
  const current = deps.process.describe(seat);
  if (current === undefined) {
    return undefined;
  }
  const version = versionOf(current);
  const reading = await kept.activity.read(seat, { version, isNow, read: () => readActivityNow(deps, seat) });
  const after = deps.process.describe(seat);
  if (after === undefined) {
    return undefined;
  }
  return asNow(reading, after);
}

/** The newest reading kept for the seat's current process, when there is one, taken or waited for by no one. */
function newestActivity(
  deps: Pick<StatusServiceDeps, "process">,
  options: { readonly seat: SeatName; readonly kept: StatusReadings },
): ActivityReading | undefined {
  const current = deps.process.describe(options.seat);
  if (current === undefined) {
    return undefined;
  }
  const newest = options.kept.activity.newest(options.seat, versionOf(current));
  if (newest === undefined) {
    return undefined;
  }
  return asNow(newest.value, current);
}

/** The state status reports for the activity of a reading: unknown when it has none. */
function reportedOf(reading: ActivityReading | undefined): StatusActivityState {
  if (reading?.activity === undefined) {
    return "unknown";
  }
  return reportedStateOf(reading.activity.state);
}

function listedOf(reading: ActivityReading | undefined): ListedActivity {
  return { reported: reportedOf(reading), assessed: reading?.activity?.state };
}

/**
 * Each seat's activity for one list. The seats are read together, and each row then answers the newest reading of
 * its own seat, so a seat whose reading the list waited for holds back no other seat's row: one read again while it
 * waited answers that new reading (10-hot-path-and-performance.md, Readings).
 */
async function readListActivity(
  deps: Pick<StatusServiceDeps, "process" | "activity" | "readings">,
  options: { readonly seats: readonly SeatName[]; readonly kept: StatusReadings },
): Promise<ListedActivity[]> {
  const { seats, kept } = options;
  const waited = await Promise.all(seats.map((seat) => readActivity(deps, { seat, kept, isNow: false })));
  return seats.map((seat, index) => listedOf(newestActivity(deps, { seat, kept }) ?? waited[index]));
}

/** The newest assistant text of the seat's transcript, read now, or the last one read when the read is late. */
async function readAssistant(
  deps: Pick<StatusServiceDeps, "process" | "transcript">,
  options: { readonly seat: SeatName; readonly kept: StatusReadings },
): Promise<string | undefined> {
  const { seat, kept } = options;
  const read = async (): Promise<string | undefined> => await deps.transcript.latestAssistant(seat);
  const current = deps.process.describe(seat);
  if (current === undefined) {
    return await read();
  }
  return await kept.assistant.read(seat, { version: versionOf(current), isNow: true, read });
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
  const { screen, episodes, declarations } = deps;
  const kept: StatusReadings = {
    activity: createReadingCache({ clock: deps.clock }),
    assistant: createReadingCache({ clock: deps.clock }),
  };

  async function readStatus(seat: SeatName): Promise<Result<StatusResult, StatusFailure>> {
    const [reading, transcriptText] = await Promise.all([
      readActivity(deps, { seat, kept, isNow: true }),
      readAssistant(deps, { seat, kept }),
    ]);
    if (reading === undefined) {
      return err({ kind: "unknownSeat", seat });
    }
    const processSnapshot = reading.process;
    let activity: Pick<StatusResult, "activity"> = {};
    if (reading.activity !== undefined) {
      activity = { activity: reading.activity };
    }
    const episodeResult = readEpisode(episodes, seat);
    const declarationResult = readDeclaration(declarations, seat);
    const screenResult = readScreen(screen, seat);
    const lastAssistant = lastAssistantOf(transcriptText, screen, seat);

    return ok({
      ...activity,
      seat,
      work: processSnapshot.work,
      launch: processSnapshot.launch,
      process: {
        pid: processSnapshot.pid,
        hasExited: processSnapshot.hasExited,
        exitCode: processSnapshot.exitCode,
        signal: processSnapshot.signal,
      },
      processSource: "process",
      screen: screenResult.value,
      screenSource: screenResult.source,
      episode: episodeResult.value,
      episodeSource: episodeResult.source,
      declaration: declarationResult.value,
      declarationSource: declarationResult.source,
      lastAssistant,
    });
  }

  return {
    status: readStatus,
    activityStateOf: async (seat: SeatName): Promise<StatusActivityState> =>
      reportedOf(await readActivity(deps, { seat, kept, isNow: false })),
    activityStatesOf: async (seats: readonly SeatName[]): Promise<StatusActivityState[]> =>
      (await readListActivity(deps, { seats, kept })).map((listed) => listed.reported),
    listedActivitiesOf: (seats: readonly SeatName[]): Promise<ListedActivity[]> =>
      readListActivity(deps, { seats, kept }),
  };
}
