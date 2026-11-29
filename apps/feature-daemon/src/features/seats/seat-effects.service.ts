import { isLabelMapEmpty } from "#kernel/label-map.ts";
import type { NewEpisode } from "./episode.repository.ts";
import type { SeatExit, SeatRecord } from "./seat.types.ts";
import { appendJournal, type SeatGeneration } from "./seat-core.service.ts";
import { foldSeatName } from "./seat-names.service.ts";
import { takeWinningEnd } from "./seat-stamps.service.ts";
import { pidOf, scopeOf } from "./seat-state-view.policy.ts";

/**
 * When the episode of the seat's process opens: now, as its process starts. A pipe seat's process its caller registers
 * again after a restart of the daemon, which carries the token it was started with, began before this daemon did, so
 * its episode opens when the process began, as the store dates it (32-pipe-seats.md section 4): the transcript
 * lookups and status date the process's evidence by its episode's start, and one dated now would take everything the
 * process wrote before the restart for an earlier process's.
 */
function openedAt(generation: SeatGeneration, process: Pick<NewEpisode, "pid" | "scope">): number {
  const { core, seat, runtime } = generation;
  let began: number | undefined;
  if (runtime.external?.token !== undefined) {
    began = core.deps.episodes.processStartOf(seat, process);
  }
  return began ?? core.deps.clock.now();
}

export function openEpisode(generation: SeatGeneration, record: SeatRecord): SeatRecord {
  const { core, seat, runtime } = generation;
  const { deps } = core;
  const pid = pidOf(record.state) ?? 0;
  const scope = scopeOf(record.state);
  const { labels } = runtime;
  const run = openedAt(generation, { pid, scope });
  // The row carries the labels, and a non-empty map is journaled in the same transaction, so
  // the stamp and its line land together or not at all (17-evaluation-layer.md section 1.4).
  const episode = deps.storage.transaction(() => {
    const opened = deps.episodes.open({
      seat,
      label: record.episodeLabel,
      provider: record.executable,
      pid,
      scope,
      startedAt: run,
      labels,
    });
    if (!isLabelMapEmpty(labels)) {
      appendJournal(core, "episode_labels_stamped", { seat, episode: opened, body: { labels } });
    }
    return opened;
  });
  return { ...record, pid, episode, run };
}

export function extendEpisode(generation: SeatGeneration, record: SeatRecord): void {
  const { core, seat, runtime } = generation;
  if (record.episode !== undefined) {
    runtime.extensionFields = core.deps.extensions.opened(record.episode, { seat, labels: runtime.labels });
  }
}

/**
 * Stops feeding the seat's screen and closes it, unless the seat was spawned to remain on exit and was not killed:
 * then its screen stays readable, frozen as the process left it, until the seat is reaped (`closeKeptScreen`).
 */
export function closeScreen(generation: SeatGeneration, record: SeatRecord): void {
  const { runtime } = generation;
  runtime.isFeeding = false;
  if (runtime.isRetainedOnExit && !record.isKillRequested) {
    return;
  }
  closeKeptScreen(generation);
}

/** Closes what a seat kept past its process: its screen, and its output log. Run when the seat is reaped. */
export function closeKeptScreen(generation: SeatGeneration): void {
  const { runtime } = generation;
  runtime.isFeeding = false;
  if (runtime.isScreenOpen) {
    runtime.isScreenOpen = false;
    generation.core.deps.screens.close(generation.seat);
  }
  closeOutputLog(generation);
}

/** Closes the seat's output log, if one is open. Its process ended, or the log was stopped or replaced. */
export function closeOutputLog(generation: SeatGeneration): void {
  const { runtime } = generation;
  const log = runtime.outputLog;
  runtime.outputLog = undefined;
  log?.close();
}

/** Tells the notices the seat exited, with how its episode ended. */
export function publishExit(
  generation: SeatGeneration,
  plan: { readonly record: SeatRecord; readonly exit: SeatExit },
): void {
  const { core, seat, runtime } = generation;
  core.deps.notices.exited(seat, {
    ...plan.exit,
    end: takeWinningEnd(core, plan.record),
    pid: plan.record.pid,
    labels: runtime.labels,
  });
  // The process that carried the name it was launched under is gone, so its next episode takes the one it is called by.
  foldSeatName(core, seat);
}
