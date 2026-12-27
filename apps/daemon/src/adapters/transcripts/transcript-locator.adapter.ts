/**
 * Finds the transcript file a seat's harness is writing, in the formats profiles name
 * (docs/harness-profiles.md section 2, docs/cli-reference.md §8):
 * - `processRecords`: `<projectsDir>/<slug>/<sessionId>.jsonl`, with `<recordsDir>/<pid>.json`.
 * - `dayFolders`: `<root>/YYYY/MM/DD/rollout-<timestamp>-<sessionId>.jsonl`, with `session_meta`.
 * - `sessionFiles`: a path template holding `{session}` (plus optional `${VAR:-default}`, `{workDir}`, `{workDirSlug}`).
 */
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import {
  isSameRootPattern,
  listRollouts,
  SESSION_START_LATENCY_MS,
  SESSION_START_SKEW_MS,
  sessionRootsOf,
} from "./rollout-days.ts";
import { couldHaveBegun, createSessionMetaReader, findRolloutsOfProcesses } from "./rollout-search.ts";
import { findSessionFile, sessionIdOfSessionFile } from "./session-files-layout.adapter.ts";
import { isSessionFileName, parseProcessSessionRecord, withoutTrailingSlash } from "./transcript.policy.ts";
import {
  createDirectoryResolver,
  isSameDirectory,
  joinPath,
  newestFirst,
  readSmallFile,
  resolveDirectory,
  resolveFolder,
  sessionFilePath,
} from "./transcript-files.ts";

/** A process's session record is a few hundred bytes; anything far larger is not one (64 KiB). */
const PROCESS_RECORD_MAX_BYTES = 65_536;

/**
 * The pinned session's file under the project folder of the workDir. The harness runs in the
 * directory the workDir resolves to and names its project folder from that, so a workDir declared
 * through a symlink is resolved first. The path is returned before the harness has written it, because
 * a pinned seat that has not recorded its first turn yet still owns that name; the readers treat a
 * file that is not there as unreadable. A pinned id that is not a plain file name names no file, so
 * the path joined from it never leaves the project folder.
 */
function findPinnedTranscript(layout: ProcessRecordsLayout, lookup: TranscriptLookup): string | undefined {
  if (lookup.sessionId === undefined || !isSessionFileName(lookup.sessionId)) {
    return undefined;
  }
  return sessionFilePath({
    projects: joinPath(lookup.homeDir, layout.projectsDir),
    projectDir: resolveDirectory(lookup.workDir),
    sessionId: lookup.sessionId,
  });
}

/**
 * The session the seat's process records under its own pid. A record an earlier process with the
 * same pid left behind was written before this one started, so it is not taken; nor is one whose cwd
 * is not the seat's workDir. The harness rewrites the record when the seat starts a new session, so
 * the transcript follows a `/clear`.
 */
function readProcessRecord(
  layout: ProcessRecordsLayout,
  lookup: ProcessLookup,
): { readonly text: string; readonly cwd: string; readonly sessionId: string } | undefined {
  const { process: seatProcess } = lookup;
  const file = readSmallFile(
    joinPath(joinPath(lookup.homeDir, layout.recordsDir), `${seatProcess.pid}.json`),
    PROCESS_RECORD_MAX_BYTES,
  );
  const earliestStartMs = seatProcess.startedAtMs - SESSION_START_SKEW_MS;
  if (file === undefined || file.modifiedAtMs < earliestStartMs) {
    return undefined;
  }
  const record = parseProcessSessionRecord(file.text);
  if (record === undefined || record.pid !== seatProcess.pid) {
    return undefined;
  }
  if (!isSameDirectory({ recorded: record.cwd, workDir: lookup.workDir, resolve: resolveDirectory })) {
    return undefined;
  }
  if (record.startedAtMs !== undefined && record.startedAtMs < earliestStartMs) {
    return undefined;
  }
  return { text: file.text, cwd: record.cwd, sessionId: record.sessionId };
}

function findTranscriptOfProcess(
  layout: ProcessRecordsLayout,
  lookup: ProcessLookup,
): RecordedTranscript | undefined {
  const record = readProcessRecord(layout, lookup);
  if (record === undefined) {
    return undefined;
  }
  // The harness names the project folder from the cwd it records, the directory it runs in.
  const path = sessionFilePath({
    projects: joinPath(lookup.homeDir, layout.projectsDir),
    projectDir: withoutTrailingSlash(record.cwd),
    sessionId: record.sessionId,
  });
  return { path, sessionId: record.sessionId };
}

/**
 * The rollout named by the pinned session id, wherever its day partition is. The harness picks the
 * file name, so an id with no rollout on disk yet leaves nothing to point at, and neither does one
 * that is not a plain file name.
 */
function findPinnedRollout(layout: DayFoldersLayout, lookup: TranscriptLookup): string | undefined {
  if (lookup.sessionId === undefined || !isSessionFileName(lookup.sessionId)) {
    return undefined;
  }
  const suffix = `-${lookup.sessionId}.jsonl`;
  const named = listRollouts(lookup.homeDir, layout).filter((path) => path.endsWith(suffix));
  return newestFirst(named)[0]?.path;
}

/** A layout whose live processes record their sessions under their pids. */
export type ProcessRecordsLayout = Extract<TranscriptLayout, { readonly format: "processRecords" }>;
/** A layout whose sessions are filed in day folders. */
export type DayFoldersLayout = Extract<TranscriptLayout, { readonly format: "dayFolders" }>;
/** A layout whose sessions are filed in a `{session}` path template. */
export type SessionFilesLayout = Extract<TranscriptLayout, { readonly format: "sessionFiles" }>;

/**
 * How far apart two process starts can be while their session windows still overlap, so that one rollout
 * may lie in both. A process started further than this from a seat's never finds the seat's rollout.
 */
export const SESSION_START_REACH_MS: number = SESSION_START_SKEW_MS + SESSION_START_LATENCY_MS;

export interface TranscriptLookup {
  readonly homeDir: string;
  readonly workDir: string;
  /** The declaration's harness session id; absent, the seat's process is asked instead. */
  readonly sessionId: string | undefined;
}

/** The session a process's own record names, and that session's transcript file. */
export interface RecordedTranscript {
  readonly path: string;
  readonly sessionId: string;
}

/** The seat's running process, as the daemon knows it. */
export interface SeatProcess {
  readonly scope?: string | undefined;
  readonly episode?: string | undefined;
  /** The seat's leader pid; a caller's wrapper may wait while descendants run the harness. */
  readonly pid: number;
  /** Wall ms the daemon stamped as the process started: its open episode's start. */
  readonly startedAtMs: number;
}

export interface ProcessLookup {
  readonly homeDir: string;
  readonly workDir: string;
  readonly process: SeatProcess;
}

/** A seat's working directory and its running process, for finding the rollout that process began. */
export interface SeatAtWork {
  readonly workDir: string;
  readonly process: SeatProcess;
}

export interface ProcessesLookup {
  readonly homeDir: string;
  readonly seats: readonly SeatAtWork[];
}

/**
 * A process start a rollout may have been begun from: the folders the process's harness files rollouts
 * in, the directory it works in, absent when it may work in any, and when its exit was seen, absent
 * while it runs or when its exit was never seen.
 */
export interface StartOfProcess {
  readonly homeDir: string;
  readonly layout: DayFoldersLayout;
  readonly process: SeatProcess;
  readonly workDir: string | undefined;
  readonly exitedAtMs: number | undefined;
}

export interface TranscriptLocator {
  findPinnedTranscript(layout: ProcessRecordsLayout, lookup: TranscriptLookup): string | undefined;
  findSessionFile(layout: SessionFilesLayout, lookup: TranscriptLookup): string | undefined;
  sessionIdOfSessionFile(
    layout: SessionFilesLayout,
    options: { readonly homeDir: string; readonly workDir: string; readonly filePath: string },
  ): string | undefined;
  findTranscriptOfProcess(
    layout: ProcessRecordsLayout,
    lookup: ProcessLookup,
  ): RecordedTranscript | undefined;
  readProcessRecord(
    layout: ProcessRecordsLayout,
    lookup: ProcessLookup,
  ): { readonly text: string } | undefined;
  findPinnedRollout(layout: DayFoldersLayout, lookup: TranscriptLookup): string | undefined;
  /** Each seat's rollout, in the order the seats are given. One walk of the day folders serves them all. */
  findRolloutsOfProcesses(layout: DayFoldersLayout, lookup: ProcessesLookup): readonly (string | undefined)[];
  /** The session id a rollout's `session_meta` names; undefined while its first line is not whole, or names none. */
  rolloutSessionIdOf(rolloutPath: string): string | undefined;
  /**
   * Whether a process could have begun the rollout from its start: the rollout is filed in one of the
   * folders its harness files rollouts in, as written or through their symlinks, its session was created
   * within the process's window and no later than its exit was seen, and it was begun in the directory
   * the process works in, when it works in one. A harness's clock reads no later than the daemon's, so a
   * session stamped after the exit was begun after it. A rollout whose first line cannot be read is taken
   * as one the process could have begun.
   */
  couldHaveBegun(rolloutPath: string, start: StartOfProcess): boolean;
}

export function createTranscriptLocator(): TranscriptLocator {
  const sessionMetaOf = createSessionMetaReader();
  return {
    findPinnedTranscript,
    findSessionFile,
    sessionIdOfSessionFile,
    findTranscriptOfProcess,
    readProcessRecord,
    findPinnedRollout,
    findRolloutsOfProcesses: (
      layout: DayFoldersLayout,
      lookup: ProcessesLookup,
    ): readonly (string | undefined)[] => findRolloutsOfProcesses(sessionMetaOf, layout, lookup),
    rolloutSessionIdOf: (rolloutPath: string): string | undefined => sessionMetaOf(rolloutPath)?.sessionId,
    couldHaveBegun: (rolloutPath: string, start: StartOfProcess): boolean =>
      couldHaveBegun(sessionMetaOf, rolloutPath, start),
  };
}

/**
 * Tells whether a `dayFolders` layout files its rollouts in a folder `layout` looks in: a root of each
 * names one folder as written, a `*` segment of either standing for whatever folder the other names
 * there, or folders they name on disk are one through their symlinks. Each layout is answered once, and
 * the folders `layout` names are listed and resolved once, for the matcher's one look.
 */
export function createFolderMatcher(
  homeDir: string,
  layout: DayFoldersLayout,
): (other: DayFoldersLayout) => boolean {
  const answers = new Map<DayFoldersLayout, boolean>();
  let ownFolders: ReadonlySet<string> | undefined;
  const isSharing = (other: DayFoldersLayout): boolean => {
    if (other.roots.some((root) => layout.roots.some((own) => isSameRootPattern(own, root)))) {
      return true;
    }
    ownFolders ??= new Set(sessionRootsOf(homeDir, layout).map(resolveFolder));
    const folders = ownFolders;
    return sessionRootsOf(homeDir, other).some((folder) => folders.has(resolveFolder(folder)));
  };
  return (other: DayFoldersLayout): boolean => {
    const known = answers.get(other);
    if (known !== undefined) {
      return known;
    }
    const answer = isSharing(other);
    answers.set(other, answer);
    return answer;
  };
}

/** Tells whether two paths name one file, as written or through their symlinks, each resolved once for the matcher's one look. */
export function createFileMatcher(): (left: string, right: string) => boolean {
  const resolve = createDirectoryResolver();
  return (left: string, right: string): boolean => left === right || resolve(left) === resolve(right);
}

/**
 * Tells whether another seat's workDir names the same directory as `workDir`, through their symlinks.
 * Each directory is resolved once for the matcher's one look.
 */
export function createWorkDirMatcher(workDir: string): (other: string) => boolean {
  const resolve = createDirectoryResolver();
  return (other: string): boolean => isSameDirectory({ recorded: other, workDir, resolve });
}
