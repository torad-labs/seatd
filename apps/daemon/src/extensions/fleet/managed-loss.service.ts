import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { parseSeatId } from "#kernel/seat-id.ts";
import type { ProgramRecord, Registration } from "./managed.port.ts";
import { liveEpisode } from "./managed-observation.service.ts";
import type { Loss } from "./managed-restore.policy.ts";
import {
  hasTerminal,
  hasTerminalFinished,
  isTerminalGone,
  isTerminalLive,
  terminalRun,
} from "./managed-terminal.service.ts";
import type { ManagedDeps } from "./task-store.port.ts";

/* Whether the episode of a launch that comes back is over, and how it ended: what decides whether it is started again. */

const OVER: ReadonlySet<ManagedLaunch["status"]> = new Set(["exited", "failed", "settled"]);

/** Whether the episode was started in another boot of the host, which nothing of it outlived. Unknown is no. */
function isOfEarlierBoot(deps: ManagedDeps, { run, scope }: Registration): boolean {
  const now = deps.io.bootId();
  return scope !== undefined && run?.bootId !== undefined && now !== undefined && run.bootId !== now;
}

/**
 * Whether the end of the episode is still being written, which says how it ended and whether somebody stopped it. That
 * of a terminal is written once its scope is empty, which may be long after its program has exited.
 */
function isEnding(deps: ManagedDeps, record: Registration): boolean {
  const { seats } = deps.features;
  const summary = seats.summary(record.seat);
  return (
    liveEpisode(deps, record) ||
    !isTerminalGone(seats, record) ||
    (summary !== undefined &&
      summary.id === record.receipt.episode &&
      (!summary.hasExited || summary.scope !== undefined))
  );
}
/** Whether the current episode has not ended, as far as is known, so that what it reports is not about a lost one. */
function isRunning(deps: ManagedDeps, record: Registration): boolean {
  // The bridge starts the terminal, which may take longer than the launch.
  const hasTerminalEnded =
    hasTerminal(record) &&
    !isTerminalLive(deps.features.seats, record) &&
    terminalRun(deps, record) !== undefined;
  return (
    liveEpisode(deps, record) &&
    !OVER.has(record.receipt.status) &&
    deps.io.program(record)?.exit === undefined &&
    !hasTerminalEnded
  );
}
/** Whether the program in the session's terminal said Done, as a pipe seat cannot. Its stop may not have come. */
function saidDone(deps: ManagedDeps, record: Registration): boolean {
  const run = terminalRun(deps, record);
  return run !== undefined && deps.io.isDone(run.id);
}

/** Whether the program ended by itself and well, which is all that seatd takes for finished work. */
function hasFinished(deps: ManagedDeps, record: Registration, program: ProgramRecord | undefined): boolean {
  if (program?.exit === undefined || program.exit.isStopped) {
    return false;
  }
  if (program.isBridge) {
    return hasTerminalFinished(deps, record);
  }
  return program.exit.code === 0;
}
function howProgramEnded(program: ProgramRecord | undefined): string | undefined {
  const exit = program?.exit;
  if (exit?.signal !== undefined) {
    return `its program was ended by ${exit.signal}`;
  }
  if (exit?.code === undefined) {
    return;
  }
  if (exit.code === 0) {
    return "its program was ended";
  }
  return `its program exited with ${exit.code}`;
}

function lostTo(reason: string): Loss {
  return { kind: "lost", reason };
}
/** Why the launch has no process of its current episode: that one was never started. */
function unstarted({ run, receipt: { status, reason } }: Registration): Loss {
  if (status === "reserved") {
    return lostTo("seatd stopped before it was started");
  }
  const refusal = reason ?? "it could not be started";
  if (run === undefined) {
    return { kind: "refused", reason: refusal };
  }
  return lostTo(refusal);
}
function lossOf(deps: ManagedDeps, record: Registration): Loss {
  if (record.scope === undefined) {
    return unstarted(record);
  }
  if (saidDone(deps, record)) {
    return { kind: "done" };
  }
  const program = deps.io.program(record);
  if (hasFinished(deps, record, program)) {
    return { kind: "finished" };
  }
  const { episode, status, reason } = record.receipt;
  const id = parseSeatId(episode ?? "");
  if (id !== undefined && deps.episodes.get(id)?.terminal?.reason === "killed") {
    return { kind: "stopped" };
  }
  if (isOfEarlierBoot(deps, record)) {
    return lostTo("the host was restarted");
  }
  if (status === "failed" && reason !== undefined) {
    return lostTo(reason);
  }
  return lostTo(howProgramEnded(program) ?? "its launcher ended before its program");
}

export { isEnding, isOfEarlierBoot, isRunning, lossOf, OVER };
