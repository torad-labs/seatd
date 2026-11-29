import { err, ok, type Result } from "#kernel/result.ts";
import type { SpawnRequest } from "./seat.types.ts";
import type { SeatGeneration } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";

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
