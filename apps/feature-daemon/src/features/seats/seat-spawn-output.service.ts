import { err, ok, type Result } from "#kernel/result.ts";
import type { SpawnRequest } from "./seat.types.ts";
import type { SeatGeneration } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";

/** The cause a parser that rejected a chunk ends the episode with, the legacy's (`events/SeatAttach.kt:123,652-667`). */
const SCREEN_WRITE_FAILED_CAUSE = "screen_write_failed";

/** Open before launch so the requested log receives the process's first output byte. */
export function openSpawnLog(generation: SeatGeneration, request: SpawnRequest): Result<void, SpawnFailure> {
  const { core, runtime } = generation;
  if (request.outputLog === undefined) {
    return ok(undefined);
  }
  const opened = core.deps.outputLogs?.open(request.outputLog, request.outputLogMaxBytes);
  if (opened?.ok === true) {
    runtime.outputLog = opened.value;
    return ok(undefined);
  }
  const reason = `the output log ${request.outputLog} could not be opened: ${opened?.error.reason ?? "this daemon writes no output logs"}`;
  dispatch(generation, { kind: "spawnFailed", reason });
  return err({ kind: "launchFailed", reason });
}

/** Copies a chunk before its screen publication, closing and reporting a failed sink without ending the seat. */
export function copyToLog(generation: SeatGeneration, chunk: Uint8Array): void {
  const { core, seat, runtime } = generation;
  const log = runtime.outputLog;
  if (log === undefined) {
    return;
  }
  const appended = log.append(chunk);
  if (!appended.ok) {
    runtime.outputLog = undefined;
    log.close();
    core.deps.logger.warn("a seat's output log failed and was stopped", {
      seat,
      path: log.path,
      reason: appended.error.reason,
    });
  }
}

/** The hot path: feed the screen, write its replies straight back, never await (10-hot-path-and-performance.md). */
export function listen(generation: SeatGeneration, seatProcess: SeatProcess): void {
  const { core, seat, runtime } = generation;
  const { clock, logger, screens } = core.deps;
  seatProcess.onData((chunk) => {
    copyToLog(generation, chunk);
    if (!runtime.isFeeding) {
      return;
    }
    let replies: Uint8Array;
    try {
      replies = screens.feed(seat, chunk);
    } catch (error) {
      // The parser rejected the chunk: the episode ends `faultTruncated` with the legacy's cause,
      // the error goes to the log, and nothing more is fed to that screen (`events/SeatAttach.kt:652-667`).
      runtime.isFeeding = false;
      logger.error("the screen parser rejected a chunk; ending the episode", {
        seat,
        parserError: String(error),
      });
      dispatch(generation, { kind: "backlogHardCap", cause: SCREEN_WRITE_FAILED_CAUSE });
      return;
    }
    if (replies.length > 0) {
      seatProcess.write(replies, "terminalReply");
    }
  });
  void seatProcess.exited
    .then(
      (exit) => {
        dispatch(generation, { kind: "processExited", at: clock.monotonicMs(), exit });
      },
      (error: unknown) => {
        logger.error("waiting for seat process exit failed; ending seat", { seat, error });
        dispatch(generation, {
          kind: "processExited",
          at: clock.monotonicMs(),
          exit: { code: undefined, signal: undefined },
        });
      },
    )
    .catch((error: unknown) => {
      logger.error("seat process exit dispatch failed", { seat, error });
    });
}
