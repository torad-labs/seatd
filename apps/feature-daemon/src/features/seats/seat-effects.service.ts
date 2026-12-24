import { isLabelMapEmpty } from "#kernel/label-map.ts";
import type { NewEpisode } from "./episode.repository.ts";
import type { SeatExit, SeatRecord } from "./seat.types.ts";
import { appendJournal, type SeatGeneration } from "./seat-core.service.ts";
import { leaderLifeOf } from "./seat-leader-life.service.ts";
import { foldSeatName } from "./seat-names.service.ts";
import { resumePipeSeatName } from "./seat-pipe-names.service.ts";
import { takeWinningEnd } from "./seat-stamps.service.ts";
import { pidOf, scopeOf } from "./seat-state-view.policy.ts";

/**
 * When the episode of the seat's process opens: now, as its process starts. A pipe seat's process its caller registers
 * again after a restart of the daemon, which carries the token it was started with, began before this daemon did, so
 * its episode opens when the process began, as the store dates it (32-pipe-seats.md section 4): the transcript
 * lookups and status date the process's evidence by its episode's start, and one dated now would take everything the
 * process wrote before the restart for an earlier process's.
 */
function episodeStart(
  generation: SeatGeneration,
  process: Pick<NewEpisode, "pid" | "scope">,
): Pick<NewEpisode, "startedAt" | "pipeOrigin"> {
  const { core, seat, runtime } = generation;
  const { episodes, clock } = core.deps;
  if (runtime.external?.token === undefined) {
    return { startedAt: clock.now() };
  }
  // Only a re-registration of the last pid and scope can continue a truncated episode.
  // Record that identity now: a later model switch changes the leader, not the session.
  const began = episodes.processStartOf(seat, process);
  if (began === undefined) {
    return { startedAt: clock.now() };
  }
  const previous = episodes.latestOf(seat);
  if (previous?.terminal?.reason === "faultTruncated" && previous.terminal.exit === undefined) {
    return { startedAt: began, pipeOrigin: previous.pipeOrigin ?? previous.id };
  }
  return { startedAt: began };
}

export function openEpisode(generation: SeatGeneration, record: SeatRecord): SeatRecord {
  const { core, seat, runtime } = generation;
  const { deps } = core;
  const pid = pidOf(record.state) ?? 0;
  const scope = scopeOf(record.state);
  const { labels } = runtime;
  const start = episodeStart(generation, { pid, scope });
  // The row carries the labels, and a non-empty map is journaled in the same transaction, so
  // the stamp and its line land together or not at all (17-evaluation-layer.md section 1.4).
  const episode = deps.storage.transaction(() => {
    const opened = deps.episodes.open({
      seat,
      label: record.episodeLabel,
      provider: record.executable,
      pid,
      leaderStart: leaderLifeOf(runtime, pid)?.start,
      scope,
      ...start,
      labels,
      kind: runtime.classification.kind,
      isEphemeral: runtime.classification.isEphemeral,
      tags: runtime.classification.tags,
    });
    if (!isLabelMapEmpty(labels)) {
      appendJournal(core, "episode_labels_stamped", { seat, episode: opened, body: { labels } });
    }
    return opened;
  });
  resumePipeSeatName(core, { seat, episode, pipeOrigin: start.pipeOrigin });
  return { ...record, pid, episode, run: start.startedAt };
}

/** Records the seat's episode under the process that took its leader's place. */
export function replaceEpisodeProcess(
  generation: SeatGeneration,
  record: SeatRecord,
  { pid }: { readonly pid: number },
): SeatRecord {
  if (record.episode !== undefined) {
    const leaderStart = leaderLifeOf(generation.runtime, pid)?.start;
    generation.core.deps.episodes.replaceProcess(record.episode, { pid, leaderStart });
  }
  return { ...record, pid };
}

export function extendEpisode(generation: SeatGeneration, record: SeatRecord): void {
  const { core, seat, runtime } = generation;
  if (record.episode !== undefined) {
    runtime.extensionFields = core.deps.extensions.opened(record.episode, { seat, labels: runtime.labels });
  }
}

/**
 * Stops feeding the seat's screen as its process ends. A seat spawned to remain on exit, and not killed, keeps its screen
 * readable, frozen as the process left it, until the seat is reaped (`closeKeptScreen`). Any other seat that ends on
 * its own keeps the text its process printed for `capture` until then, in place of its screen: a program that refuses
 * at once still leaves what it said. A killed seat is reaped as it settles, so it keeps nothing.
 */
export function closeScreen(generation: SeatGeneration, record: SeatRecord): void {
  const { runtime } = generation;
  runtime.isFeeding = false;
  if (record.isKillRequested) {
    closeKeptScreen(generation);
    return;
  }
  if (runtime.isRetainedOnExit) {
    return;
  }
  closeOutputLog(generation);
  if (runtime.isScreenOpen) {
    generation.core.deps.screens.freeze(generation.seat);
  }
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

/**
 * The SIGKILL of a seat's leader. While a scope's stop is retried it backs that stop up only through the process's own
 * exact handle, which answers false rather than queue a signal for a later link, and which a process known by a pid
 * alone never has: nothing is sent to a process no handle is bound to, and the stop and its retries are the scope's.
 */
export function killLeader(generation: SeatGeneration, record: SeatRecord): void {
  const { core, seat, runtime } = generation;
  if (record.state.kind !== "killing" || record.state.scope === undefined) {
    runtime.process?.signal("SIGKILL");
    return;
  }
  runtime.process?.stopExact?.(core.deps.clock).catch((error: unknown) => {
    core.deps.logger.warn("the kill backing up a scope stop was not confirmed", {
      seat,
      error: String(error),
    });
  });
}
