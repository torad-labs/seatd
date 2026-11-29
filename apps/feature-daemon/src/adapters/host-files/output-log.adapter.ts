import { closeSync, constants, fstatSync, openSync, writeSync } from "node:fs";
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

/** The append descriptor and owner-only creation mode require the confined node:fs adapter. */
export function createOutputLogs(): SeatOutputLogs {
  return {
    open: (path: AbsolutePath, maxBytes?: number): Result<OutputLogSink, OutputLogFailure> => {
      try {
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
