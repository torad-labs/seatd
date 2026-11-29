/**
 * The search for the rollout a seat's process began, and the question of whether a process could
 * have begun a rollout. Each rollout's `session_meta` first line is read once and remembered, so a
 * look costs the folder listings.
 */

import {
  type DayRange,
  type RolloutFile,
  rolloutsBetween,
  type SessionRoots,
  type SessionWindow,
  sessionRootsOf,
  sessionsRootOf,
  sessionWindowOf,
} from "./rollout-days.ts";
import { parseSessionMeta, type SessionMeta } from "./transcript.policy.ts";
import type { DirectoryResolver } from "./transcript-files.ts";
import {
  createDirectoryResolver,
  isSameDirectory,
  readFirstLine,
  resolveFolder,
} from "./transcript-files.ts";

/** Fleet looked at no more than the 400 newest rollouts for a seat's session. */
const MAX_ROLLOUT_CANDIDATES = 400;
/** A rollout's first line is its `session_meta`, about 23 KB of it the base instructions. */
const SESSION_META_MAX_BYTES = 131_072;
/** A rollout's `session_meta` never changes once written, so it is read once; this bounds the memory. */
const SESSION_META_CAP = 4096;
/** A day string no real day sorts after, and one none sorts before, to start a least and a most from. */
const AFTER_EVERY_DAY = "9999";
const BEFORE_EVERY_DAY = "0000";

/** The `session_meta` a rollout opens with, or undefined for one that is not readable yet or names none. */
type SessionMetaReader = (path: string) => SessionMeta | undefined;

/** A seat's working directory, and when its process started. */
interface SeatWork {
  readonly workDir: string;
  readonly process: { readonly startedAtMs: number };
}

/** A process start a rollout may have been begun from. */
interface ProcessStart {
  readonly homeDir: string;
  readonly layout: SessionRoots;
  readonly process: { readonly startedAtMs: number };
  readonly workDir: string | undefined;
  readonly exitedAtMs: number | undefined;
}

/** The earliest rollout found so far, and when its session began. */
interface EarliestRollout {
  readonly path: string;
  readonly startedAtMs: number;
}

/** Reads each rollout's `session_meta` once. Never remembers a line still being written. */
function createSessionMetaReader(): SessionMetaReader {
  // Path to its session_meta, or undefined for a first line that is not one.
  const sessionMetas = new Map<string, SessionMeta | undefined>();
  return (path: string): SessionMeta | undefined => {
    if (sessionMetas.has(path)) {
      return sessionMetas.get(path);
    }
    const first = readFirstLine(path, SESSION_META_MAX_BYTES);
    if (first.kind === "pending") {
      return undefined;
    }
    let meta: SessionMeta | undefined;
    if (first.kind === "line") {
      meta = parseSessionMeta(first.text);
    }
    if (sessionMetas.size >= SESSION_META_CAP) {
      sessionMetas.clear();
    }
    sessionMetas.set(path, meta);
    return meta;
  };
}

function isStartedOutside(meta: SessionMeta, window: SessionWindow): boolean {
  return meta.startedAtMs < window.fromMs || meta.startedAtMs > window.toMs;
}

/** Whether a session that began at `meta` is the earlier of it and the earliest so far, the path breaking a tie. */
function isEarlier(options: {
  readonly meta: SessionMeta;
  readonly path: string;
  readonly earliest: EarliestRollout | undefined;
}): boolean {
  const { meta, path, earliest } = options;
  return (
    earliest === undefined ||
    meta.startedAtMs < earliest.startedAtMs ||
    (meta.startedAtMs === earliest.startedAtMs && path < earliest.path)
  );
}

/**
 * The earliest rollout in the seat's workDir whose session was created within the seat's window,
 * among the newest rollouts in the day folders around it. Only each candidate's first line is read,
 * once, so a look costs the folder listings.
 */
function earliestRolloutOf(options: {
  readonly rollouts: readonly RolloutFile[];
  readonly seat: SeatWork;
  readonly resolve: DirectoryResolver;
  readonly sessionMetaOf: SessionMetaReader;
}): string | undefined {
  const { seat, resolve, sessionMetaOf } = options;
  const window = sessionWindowOf(seat.process);
  const candidates = options.rollouts
    .filter((rollout) => rollout.day >= window.fromDay && rollout.day <= window.toDay)
    .slice(0, MAX_ROLLOUT_CANDIDATES);
  let earliest: EarliestRollout | undefined;
  for (const { path } of candidates) {
    const meta = sessionMetaOf(path);
    if (
      meta !== undefined &&
      !isStartedOutside(meta, window) &&
      isSameDirectory({ recorded: meta.cwd, workDir: seat.workDir, resolve }) &&
      isEarlier({ meta, path, earliest })
    ) {
      earliest = { path, startedAtMs: meta.startedAtMs };
    }
  }
  return earliest?.path;
}

function earlierDay(least: string, day: string): string {
  if (day < least) {
    return day;
  }
  return least;
}

function laterDay(most: string, day: string): string {
  if (day > most) {
    return day;
  }
  return most;
}

/** Newest first by name: a rollout's name starts `rollout-<local timestamp>`, so it orders by creation. */
function byNameNewestFirst(left: RolloutFile, right: RolloutFile): 1 | -1 {
  if (left.name < right.name) {
    return 1;
  }
  return -1;
}

/** The day folders that hold a rollout any of the seats' sessions may have begun. */
function daysOfSeats(seats: readonly SeatWork[]): DayRange {
  const windows = seats.map((seat) => sessionWindowOf(seat.process));
  return {
    fromDay: windows.reduce((least, window) => earlierDay(least, window.fromDay), AFTER_EVERY_DAY),
    toDay: windows.reduce((most, window) => laterDay(most, window.toDay), BEFORE_EVERY_DAY),
  };
}

/**
 * Each seat's answer is the earliest rollout in its window, so a neighbour's rollout created earlier in
 * that window stays the answer after the seat's own is written; the seat's own is the answer only when
 * it is the earliest there. Telling the two apart is the caller's job, by asking whether another
 * process could have begun the answer (`couldHaveBegun`).
 * The answer is not remembered, so a rollout whose first line was still being written counts from the
 * look that reads it whole.
 */
function findRolloutsOfProcesses(
  sessionMetaOf: SessionMetaReader,
  layout: SessionRoots,
  lookup: { readonly homeDir: string; readonly seats: readonly SeatWork[] },
): readonly (string | undefined)[] {
  if (lookup.seats.length === 0) {
    return [];
  }
  const days = daysOfSeats(lookup.seats);
  const rollouts = sessionRootsOf(lookup.homeDir, layout)
    .flatMap((root) => rolloutsBetween(root, days))
    .sort(byNameNewestFirst);
  const resolve = createDirectoryResolver();
  return lookup.seats.map((seat) => earliestRolloutOf({ rollouts, seat, resolve, sessionMetaOf }));
}

/**
 * Whether a process could have begun the rollout from its start: the rollout is filed in one of the
 * folders its harness files rollouts in, as written or through their symlinks, its session was created
 * within the process's window and no later than its exit was seen, and it was begun in the directory
 * the process works in, when it works in one. A rollout whose first line cannot be read is taken as one
 * the process could have begun.
 */
function couldHaveBegun(sessionMetaOf: SessionMetaReader, rolloutPath: string, start: ProcessStart): boolean {
  const meta = sessionMetaOf(rolloutPath);
  if (meta === undefined) {
    return true;
  }
  const window = sessionWindowOf(start.process);
  const isBegunInWindow =
    meta.startedAtMs >= window.fromMs &&
    meta.startedAtMs <= window.toMs &&
    (start.exitedAtMs === undefined || meta.startedAtMs <= start.exitedAtMs);
  if (!isBegunInWindow) {
    return false;
  }
  const isInWorkDir =
    start.workDir === undefined ||
    isSameDirectory({ recorded: meta.cwd, workDir: start.workDir, resolve: createDirectoryResolver() });
  if (!isInWorkDir) {
    return false;
  }
  const root = resolveFolder(sessionsRootOf(rolloutPath));
  return sessionRootsOf(start.homeDir, start.layout).some((folder) => resolveFolder(folder) === root);
}

export type { SessionMetaReader };
export { couldHaveBegun, createSessionMetaReader, findRolloutsOfProcesses };
