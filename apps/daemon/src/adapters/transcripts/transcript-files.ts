/**
 * The reads and folder walks the transcript locator is made of: paths joined and resolved through
 * their symlinks, folders listed, and the first line or the whole of a small file read in one go.
 * A path that is not there, or not readable, answers as nothing found; any other error is thrown.
 */
import { fstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { hasErrorCode } from "@seatd/protocol/thrown-error";
import { isSameWorkDir, slugifyWorkDir, withoutTrailingSlash } from "./transcript.policy.ts";
import { NEWLINE_BYTE, NotRegularFileError, readRange, withDescriptor } from "./transcript-bytes.adapter.ts";

const utf8 = new TextDecoder();

/** Transient OS/filesystem error codes expected when probing rotating files or exiting processes. */
const EXPECTED_FS_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "EISDIR",
  "ENXIO",
  "ENAMETOOLONG",
  "EAGAIN",
  "ESRCH",
]);

function isExpectedFsError(error: unknown): boolean {
  return hasErrorCode(error, EXPECTED_FS_ERROR_CODES);
}

interface TranscriptFile {
  readonly path: string;
  readonly modifiedAtMs: number;
}

/** A first line read whole; a line still being written, so worth reading again; or one that never will be usable. */
type FirstLine =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "pending" }
  | { readonly kind: "unusable" };

interface SmallFile {
  readonly text: string;
  readonly modifiedAtMs: number;
}

/** Maps a directory to the directory it names once its symlinks are followed. */
type DirectoryResolver = (path: string) => string;

function joinPath(base: string, suffix: string): string {
  if (suffix.startsWith("/")) {
    return suffix;
  }
  let normalized = base;
  if (base.endsWith("/")) {
    normalized = base.slice(0, -1);
  }
  return `${normalized}/${suffix}`;
}

/**
 * The directory a path names once every symlink in it is followed. A path that cannot be resolved,
 * such as one that is not there, is taken as written.
 */
function resolveDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isExpectedFsError(error)) {
      return withoutTrailingSlash(path);
    }
    throw error;
  }
}

/**
 * The folder a path names once every symlink in it is followed. A folder not there yet is named under
 * the nearest one above it that is, so a root a harness has still to make resolves as it will once made.
 */
function resolveFolder(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (!isExpectedFsError(error)) {
      throw error;
    }
    const cut = path.lastIndexOf("/");
    if (cut <= 0) {
      return path;
    }
    return joinPath(resolveFolder(path.slice(0, cut)), path.slice(cut + 1));
  }
}

/** Resolves each path once for the length of one look; a symlink may be repointed between looks. */
function createDirectoryResolver(): DirectoryResolver {
  const resolved = new Map<string, string>();
  return (path: string): string => {
    const known = resolved.get(path);
    if (known !== undefined) {
      return known;
    }
    const real = resolveDirectory(path);
    resolved.set(path, real);
    return real;
  };
}

/** Whether a recorded cwd and a workDir name one directory: as written, or through their symlinks. */
function isSameDirectory(options: {
  readonly recorded: string;
  readonly workDir: string;
  readonly resolve: DirectoryResolver;
}): boolean {
  const { recorded, workDir, resolve } = options;
  return isSameWorkDir(recorded, workDir) || resolve(recorded) === resolve(workDir);
}

function modifiedAtMs(path: string): number | undefined {
  try {
    const stat = statSync(path);
    if (stat.isFile()) {
      return stat.mtimeMs;
    }
    return undefined;
  } catch (error) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

function scanFiles(options: { readonly cwd: string; readonly pattern: string }): string[] {
  try {
    const relative = [...new Bun.Glob(options.pattern).scanSync({ cwd: options.cwd, onlyFiles: true })];
    return relative.map((name) => joinPath(options.cwd, name));
  } catch (error) {
    if (isExpectedFsError(error)) {
      return [];
    }
    throw error;
  }
}

function listFolder(path: string): string[] {
  try {
    return readdirSync(path);
  } catch (error) {
    if (isExpectedFsError(error)) {
      return [];
    }
    throw error;
  }
}

/** Newest modification first; equal times fall back to the path so the order is stable. */
function newestFirst(paths: readonly string[]): TranscriptFile[] {
  const files: TranscriptFile[] = [];
  for (const path of paths) {
    const modifiedAt = modifiedAtMs(path);
    if (modifiedAt !== undefined) {
      files.push({ path, modifiedAtMs: modifiedAt });
    }
  }
  return files.sort((left, right) => {
    if (left.modifiedAtMs !== right.modifiedAtMs) {
      return right.modifiedAtMs - left.modifiedAtMs;
    }
    if (left.path < right.path) {
      return 1;
    }
    return -1;
  });
}

/**
 * The file's first line, from one read of at most `maxBytes`. A file that cannot be opened is read
 * again next time, as is a first line with no newline yet: the harness may still be writing it.
 */
function readFirstLine(path: string, maxBytes: number): FirstLine {
  let bytes: Uint8Array;
  try {
    bytes = withDescriptor(path, (descriptor) =>
      readRange(descriptor, { from: 0, to: Math.min(fstatSync(descriptor).size, maxBytes) }),
    );
  } catch (error) {
    if (error instanceof NotRegularFileError || isExpectedFsError(error)) {
      return { kind: "pending" };
    }
    throw error;
  }
  const end = bytes.indexOf(NEWLINE_BYTE);
  if (end >= 0) {
    return { kind: "line", text: utf8.decode(bytes.subarray(0, end)) };
  }
  if (bytes.length >= maxBytes) {
    return { kind: "unusable" };
  }
  return { kind: "pending" };
}

/** A whole small file and when it was last written; undefined when it is not there, too large, or unreadable. */
function readSmallFile(path: string, maxBytes: number): SmallFile | undefined {
  try {
    return withDescriptor(path, (descriptor): SmallFile | undefined => {
      const { size, mtimeMs } = fstatSync(descriptor);
      if (size > maxBytes) {
        return undefined;
      }
      return { text: utf8.decode(readRange(descriptor, { from: 0, to: size })), modifiedAtMs: mtimeMs };
    });
  } catch (error) {
    if (error instanceof NotRegularFileError || isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** The file a session is kept in, under the project folder named from the directory the harness ran in. */
function sessionFilePath(options: {
  readonly projects: string;
  readonly projectDir: string;
  readonly sessionId: string;
}): string {
  return joinPath(
    joinPath(options.projects, slugifyWorkDir(options.projectDir)),
    `${options.sessionId}.jsonl`,
  );
}

export type { DirectoryResolver, FirstLine };
export {
  createDirectoryResolver,
  isExpectedFsError,
  isSameDirectory,
  joinPath,
  listFolder,
  modifiedAtMs,
  newestFirst,
  readFirstLine,
  readSmallFile,
  resolveDirectory,
  resolveFolder,
  scanFiles,
  sessionFilePath,
};
