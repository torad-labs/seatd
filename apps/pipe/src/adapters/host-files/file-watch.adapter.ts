import { statSync, watch } from "node:fs";

/*
 * Confined `node:fs` directory-watcher and file-identity adapter for `seatd-pipe` (`11-bun-native-policy.md`):
 * Bun exposes no native `inotify`/`FSEvents` directory watcher or inode identity API, so this adapter watches
 * a target file's parent directory (surviving atomic rename/replace) and reads `(size, ino, dev)` for truncation
 * and rotation detection.
 */

interface FileWatchHandle {
  close(): void;
}

interface FileIdentity {
  readonly size: number;
  readonly ino: number;
  readonly dev: number;
  readonly mtimeMs: number;
}

interface WatchDirectoryFileOptions {
  readonly dirPath: string;
  readonly fileName: string;
  onEvent(): void;
  onError?(): void;
}

const STAT_ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"]);
const WATCH_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ENOSPC",
  "EMFILE",
  "EACCES",
  "EPERM",
]);
const WATCH_CLOSE_IGNORED_CODES: ReadonlySet<string> = new Set(["EBADF", "ENOENT", "EINVAL"]);
const decoder = new TextDecoder();

function hasErrnoCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.has(error.code);
}

/**
 * Decides whether a directory `fs.watch` event should notify a watcher of `fileName`.
 * Missing/empty filenames (`null`, `undefined`, `""`, `"."`) can arrive on macOS FSEvents and Linux inotify
 * when the OS does not supply a child name, so they are treated as matching rather than dropped.
 */
function matchesWatchedFile(changed: string | Uint8Array | null | undefined, fileName: string): boolean {
  if (changed === null || changed === undefined) {
    return true;
  }
  let name: string;
  if (typeof changed === "string") {
    name = changed;
  } else {
    name = decoder.decode(changed);
  }
  if (name.length === 0 || name === ".") {
    return true;
  }
  if (name.startsWith("./")) {
    name = name.slice("./".length);
  }
  return name === fileName;
}

/** Reads `(size, ino, dev)` for `path`, or `undefined` when the file does not exist or cannot be stated. */
function readFileIdentity(path: string): FileIdentity | undefined {
  try {
    const stats = statSync(path);
    if (stats.isFile()) {
      const { size, ino, dev, mtimeMs } = stats;
      return { size, ino, dev, mtimeMs };
    }
    return undefined;
  } catch (error: unknown) {
    if (hasErrnoCode(error, STAT_ABSENT_CODES)) {
      return undefined;
    }
    throw error;
  }
}

/** Watches `dirPath` via `inotify`/`FSEvents` for changes to `fileName`, returning `undefined` if unavailable. */
function watchDirectoryFile(options: WatchDirectoryFileOptions): FileWatchHandle | undefined {
  try {
    let isClosed = false;
    const watcher = watch(options.dirPath, { persistent: false }, (_eventType, changed) => {
      if (!isClosed && matchesWatchedFile(changed, options.fileName)) {
        options.onEvent();
      }
    });
    const close = (): void => {
      if (isClosed) {
        return;
      }
      isClosed = true;
      try {
        watcher.close();
      } catch (error: unknown) {
        if (!hasErrnoCode(error, WATCH_CLOSE_IGNORED_CODES)) {
          throw error;
        }
      }
    };
    watcher.on("error", () => {
      close();
      options.onError?.();
    });
    return { close };
  } catch (error: unknown) {
    if (hasErrnoCode(error, WATCH_UNAVAILABLE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

export type { FileIdentity, FileWatchHandle, WatchDirectoryFileOptions };
export { matchesWatchedFile, readFileIdentity, watchDirectoryFile };
