/**
 * Pure transcript helpers: Fleet normalization, slugification, turn extraction, and the records a
 * harness keeps about its own session. No I/O. Every I/O boundary lives in the adapter.
 */

/** A session id that names a file: no separator and no leading dot, so it never leaves its folder. */
const SESSION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const WHITESPACE_RUN = /\s+/gu;
const NOT_ALPHANUMERIC = /[^A-Za-z0-9]/gu;
const TRAILING_SLASHES = /\/+$/u;

/** An object as JSON reads one, or a fixture writes one: its fields are looked up by name and checked where used. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (isRecord(parsed) && !Array.isArray(parsed)) {
    return parsed;
  }
  return undefined;
}

function wallMsOf(timestamp: unknown): number | undefined {
  if (typeof timestamp !== "string") {
    return undefined;
  }
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) {
    return undefined;
  }
  return parsed;
}

/** The path without trailing slashes, which name the same directory; the root stays `/`. */
export function withoutTrailingSlash(path: string): string {
  if (path.length <= 1) {
    return path;
  }
  const trimmed = path.replace(TRAILING_SLASHES, "");
  if (trimmed.length === 0) {
    return "/";
  }
  return trimmed;
}

/**
 * Whether a session id can be joined into a transcript path: a plain file name, so the path it makes
 * stays inside the harness's own folder. A pinned id is checked here as well as at declare, since the
 * store may hold one written before declare checked it.
 */
export function isSessionFileName(sessionId: string): boolean {
  return SESSION_FILE_NAME.test(sessionId);
}

export function normalizeTranscriptText(text: string): string {
  return text.replace(WHITESPACE_RUN, " ").trim();
}

/**
 * The folder a harness names after a work directory, as Claude Code names its project folders (`{workDirSlug}`): one
 * dash for each UTF-16 unit that is not a letter or a digit, so a character outside the Basic Multilingual Plane gives
 * two, as the slug did before the `u` flag. It is lossy, as Claude Code's is: a `-` already in the path is not escaped,
 * so `/repo/foo-bar` and `/repo-foo/bar` share `-repo-foo-bar`, and a layout that files sessions under it needs session
 * ids unique across folders (docs/harness-profiles.md, Transcripts).
 */
export function slugifyWorkDir(workDir: string): string {
  return workDir.replace(NOT_ALPHANUMERIC, (character) => "-".repeat(character.length));
}

/**
 * Whether a harness's recorded cwd is the seat's workDir as written, a trailing slash aside. The paths
 * are only compared as text: two that differ may still name one directory through a symlink, which
 * only the filesystem can tell.
 */
export function isSameWorkDir(recorded: string, workDir: string): boolean {
  return withoutTrailingSlash(recorded) === withoutTrailingSlash(workDir);
}

/** What a `processRecords` harness's live process records about itself in `<recordsDir>/<pid>.json`. */
export interface ProcessSessionRecord {
  readonly pid: number;
  readonly sessionId: string;
  readonly cwd: string;
  /** Wall ms the process began its session; undefined when the record does not say. */
  readonly startedAtMs: number | undefined;
}

/** Undefined when the text is not such a record, or its session id could not name a transcript file. */
export function parseProcessSessionRecord(text: string): ProcessSessionRecord | undefined {
  const record = parseObject(text);
  if (record === undefined) {
    return undefined;
  }
  const { pid, sessionId, cwd, startedAt } = record;
  if (typeof pid !== "number" || typeof cwd !== "string" || typeof sessionId !== "string") {
    return undefined;
  }
  if (!isSessionFileName(sessionId)) {
    return undefined;
  }
  let startedAtMs: number | undefined;
  if (typeof startedAt === "number" && Number.isFinite(startedAt)) {
    startedAtMs = startedAt;
  }
  return { pid, sessionId, cwd, startedAtMs };
}

/** The first line of a `dayFolders` rollout: the session's working directory, and when the session began. */
export interface SessionMeta {
  readonly cwd: string;
  /** Wall ms the harness opened the session, which is before it wrote this line. */
  readonly startedAtMs: number;
  /**
   * The rollout's own session id, `payload.id`: the id its file name ends with and a resume takes. A
   * subagent's rollout names its parent in `payload.session_id`, so that one is never read. Undefined
   * when the line names none, or one that is not a plain file name.
   */
  readonly sessionId: string | undefined;
}

/** Undefined when the line is not a `session_meta` that names a cwd and a start. */
export function parseSessionMeta(line: string): SessionMeta | undefined {
  const record = parseObject(line);
  if (record === undefined || record.type !== "session_meta") {
    return undefined;
  }
  const { payload } = record;
  if (!isRecord(payload)) {
    return undefined;
  }
  const { cwd, timestamp, id } = payload;
  if (typeof cwd !== "string") {
    return undefined;
  }
  // The payload's timestamp is the session's start; the line's own is when it was written.
  const startedAtMs = wallMsOf(timestamp) ?? wallMsOf(record.timestamp);
  if (startedAtMs === undefined) {
    return undefined;
  }
  let sessionId: string | undefined;
  if (typeof id === "string" && isSessionFileName(id)) {
    sessionId = id;
  }
  return { cwd, startedAtMs, sessionId };
}
