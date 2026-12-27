import { closeSync, constants, fstatSync, openSync, realpathSync, writeSync } from "node:fs";
import type {
  OutputLogFailure,
  OutputLogSink,
  SeatOutputLogs,
} from "#features/seats/seat-output-log.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok, type Result } from "#kernel/result.ts";

/** Owner-only, as every file the daemon writes for its user. */
const OWNER_ONLY = 0o600;
/** Open without following links and without blocking on a FIFO put in the log path's place. */
const APPEND_FLAGS: number =
  constants.O_WRONLY + constants.O_CREAT + constants.O_APPEND + constants.O_NOFOLLOW + constants.O_NONBLOCK;

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function retainedChunk(descriptor: number, chunk: Uint8Array, maxBytes: number | undefined): Uint8Array {
  if (maxBytes === undefined) {
    return chunk;
  }
  // Inspect the descriptor, not the path: reopenings and other sinks share the same file budget.
  const remaining = Math.max(0, maxBytes - fstatSync(descriptor).size);
  return chunk.subarray(0, remaining);
}

/** A bounded diagnostic stops retaining bytes, never the PTY stream or its screen publication. */
function sinkOf(path: AbsolutePath, descriptor: number, maxBytes: number | undefined): OutputLogSink {
  let isOpen = true;
  return {
    path,
    append: (chunk: Uint8Array): Result<void, OutputLogFailure> => {
      if (!isOpen) {
        return err({ reason: "the output log is closed" });
      }
      try {
        const retained = retainedChunk(descriptor, chunk, maxBytes);
        let written = 0;
        while (written < retained.byteLength) {
          const took = writeSync(descriptor, retained, written);
          if (took === 0) {
            return err({ reason: "the output log took no bytes" });
          }
          written += took;
        }
        return ok(undefined);
      } catch (error) {
        return err({ reason: reasonOf(error) });
      }
    },
    close: (): void => {
      if (isOpen) {
        isOpen = false;
        closeSync(descriptor);
      }
    },
  };
}

/**
 * Whether the log would land in the daemon's own folder, where its tokens, sockets and records are: a seat's output
 * appended there could forge a token or spoil a record. The folder holding the log is judged with every link
 * followed, since the open refuses a link only in the path's last name.
 */
function isInOwnFolder(path: AbsolutePath, ownFolder: AbsolutePath | undefined): boolean {
  if (ownFolder === undefined) {
    return false;
  }
  // The folder holding the log: the path up to its last name, or the root for a name directly under it.
  const holder = realpathSync(path.slice(0, Math.max(1, path.lastIndexOf("/"))));
  const own = realpathSync(ownFolder);
  return holder === own || holder.startsWith(`${own}/`);
}

const TRAILING_SLASHES = /\/+$/u;

function joinResolved(real: string, tail: readonly string[]): string {
  if (tail.length === 0) {
    return real;
  }
  if (real === "/") {
    return `/${tail.join("/")}`;
  }
  return `${real}/${tail.join("/")}`;
}

function stepParent(cursor: string, tail: string[]): string | undefined {
  if (cursor === "/") {
    return undefined;
  }
  const slash = cursor.lastIndexOf("/");
  tail.unshift(cursor.slice(slash + 1));
  if (slash <= 0) {
    return "/";
  }
  return cursor.slice(0, slash);
}

/**
 * Resolves parent-directory symlinks on an absolute POSIX path by resolving the deepest existing
 * ancestor via `realpathSync` and appending the remaining non-existent leaf segments.
 */
export function resolveExistingAncestor(rawPath: string): string | undefined {
  if (!rawPath.startsWith("/")) {
    return undefined;
  }
  const tail: string[] = [];
  let cursor: string | undefined = rawPath.replace(TRAILING_SLASHES, "") || "/";
  while (cursor !== undefined) {
    try {
      return joinResolved(realpathSync(cursor), tail);
    } catch (error) {
      if (!(error instanceof Error)) {
        return undefined;
      }
      cursor = stepParent(cursor, tail);
    }
  }
  return undefined;
}

/**
 * The append descriptor and owner-only creation mode require the confined node:fs adapter. `ownFolder` is the
 * daemon's root, which no log may be written into.
 */
export function createOutputLogs(ownFolder?: AbsolutePath): SeatOutputLogs {
  return {
    open: (path: AbsolutePath, maxBytes?: number): Result<OutputLogSink, OutputLogFailure> => {
      try {
        if (isInOwnFolder(path, ownFolder)) {
          throw new Error("the output log would be written into seatd's own folder");
        }
        const descriptor = openSync(path, APPEND_FLAGS, OWNER_ONLY);
        try {
          const stats = fstatSync(descriptor);
          if (!stats.isFile()) {
            throw new Error("the output log path is not a regular file");
          }
          if (maxBytes !== undefined && stats.size > maxBytes) {
            throw new Error("the existing output file exceeds the requested diagnostic byte limit");
          }
          return ok(sinkOf(path, descriptor, maxBytes));
        } catch (error) {
          closeSync(descriptor);
          throw error;
        }
      } catch (error) {
        return err({ reason: reasonOf(error) });
      }
    },
  };
}
