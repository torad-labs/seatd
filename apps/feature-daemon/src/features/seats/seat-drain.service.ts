import type { TimerId } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { EPISODE_END_NAMES, HOLDER_ENDED_CAUSE, type SeatRecord } from "./seat.types.ts";
import { appendJournal, isLedByDaemon, type SeatCore, type SeatGeneration } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { retryPendingStamps, stamp } from "./seat-stamps.service.ts";
import { isEndPending, scopeOf } from "./seat-state-view.policy.ts";

/** The cause every episode recovered at startup is stamped with after a run that did not end gracefully. */
const RECOVERY_CAUSE = "daemon restart: the previous run did not end gracefully";

/**
 * Shutdown stamps the seats it interrupts before stopping them. A leader already completed keeps its
 * pending natural end until scope cleanup decides it. The first stamp wins (06-state-machines.md, section 2).
 */
function stampAndStop(generation: SeatGeneration, record: SeatRecord): void {
  const { kind } = record.state;
  if (kind === "stuck" && generation.runtime.stopTimer !== undefined) {
    generation.core.deps.clock.clearTimer(generation.runtime.stopTimer);
    generation.runtime.stopTimer = undefined;
  }
  if (hasUnstampedEnd(kind) && !isEndPending(record.state)) {
    stamp(generation.core, record, { reason: "daemonShutdown", cause: undefined });
  }
  if (kind === "live") {
    dispatch(generation, { kind: "killRequested" });
  }
}

/**
 * The seats that have not settled, and the episodes whose stamp is unwritten, each counted once. A seat led by this
 * daemon settles when the daemon exits, so it is not waited for.
 */
function unsettledCount(core: SeatCore): number {
  const unsettled = core.deps.registry
    .live()
    .filter((record) => record.state.kind !== "settled" && !isLedByDaemon(core, record));
  const counted = new Set(unsettled.map((record) => record.episode));
  const unwritten = [...core.pendingStamps.keys()].filter((episode) => !counted.has(episode));
  return unsettled.length + unwritten.length;
}

/** Whether a seat in this state has ended for good: settled, or stuck behind a scope that would not stop. */
function isEnded(record: SeatRecord): boolean {
  return record.state.kind === "settled" || record.state.kind === "stuck";
}

/** Stamps one open episode the previous run left, and journals it when the stamp won. Returns whether it won. */
function stampRecovered(
  core: SeatCore,
  episode: { readonly id: EpisodeId; readonly seat: SeatName; readonly cause: string },
): boolean {
  const isWinner = core.deps.episodes.stampTerminal(episode.id, {
    reason: "faultTruncated",
    at: core.deps.clock.now(),
    exit: undefined,
    cause: episode.cause,
  });
  if (isWinner) {
    appendJournal(core, "episode_terminated", {
      seat: episode.seat,
      episode: episode.id,
      body: { reason: EPISODE_END_NAMES.faultTruncated },
    });
  }
  return isWinner;
}

/**
 * What a recovered episode is stamped with. A graceful run stamped every seat it ended, so what it left open
 * were the seats it handed to the terminal holder, and one no holder handed back ended with the holder.
 */
function recoveryCauseOf(isPreviousRunGraceful: boolean): typeof HOLDER_ENDED_CAUSE | typeof RECOVERY_CAUSE {
  if (isPreviousRunGraceful) {
    return HOLDER_ENDED_CAUSE;
  }
  return RECOVERY_CAUSE;
}

/** SIGKILLs a seat's leader if it is running, logging a signal that throws. */
function killLeader(core: SeatCore, record: SeatRecord): void {
  try {
    core.runtimes.get(record.seat)?.process?.signal("SIGKILL");
  } catch (error) {
    core.deps.logger.warn("emergency kill could not signal a seat", {
      seat: record.seat,
      error: String(error),
    });
  }
}

/** Stops a scope without waiting for the answer, logging a stop that fails or throws. */
function stopScopeUnawaited(core: SeatCore, seat: SeatName, scope: ScopeName): void {
  try {
    void core.deps.scopes.stop(scope).then(
      () => undefined,
      (stopError: unknown) => {
        core.deps.logger.warn("emergency stop could not stop a scope", {
          seat,
          scope,
          stopError: String(stopError),
        });
      },
    );
  } catch (error) {
    core.deps.logger.warn("emergency stop could not stop a scope", {
      seat,
      scope,
      stopError: String(error),
    });
  }
}

function emergencyStop(core: SeatCore, record: SeatRecord): void {
  const { state } = record;
  if (state.kind === "live" || state.kind === "killing") {
    killLeader(core, record);
  }
  const scope = scopeOf(state);
  const isConfirmedStopped = state.kind === "killing" && state.isScopeStopConfirmed;
  if (scope !== undefined && !isConfirmedStopped) {
    stopScopeUnawaited(core, record.seat, scope);
  }
}

/** Whether a seat in this state has an episode whose end is not yet stamped. */
export function hasUnstampedEnd(kind: SeatRecord["state"]["kind"]): boolean {
  return kind === "live" || kind === "killing" || kind === "exitedAwaitingScope";
}

/** Ends a seat whose launch answered after the drain began, as the drain ended the seats it found. */
export function stopForDrain(generation: SeatGeneration): void {
  const record = generation.core.deps.registry.get(generation.seat);
  if (record !== undefined) {
    stampAndStop(generation, record);
  }
}

/**
 * Settles once every seat is as `isQuiet` asks, or the deadline passes: unless it says otherwise, settled, stuck, or
 * led by this daemon, which ends with the daemon and not before.
 */
export function waitForSettled(
  core: SeatCore,
  options: { readonly deadlineMs: number; isQuiet?(record: SeatRecord): boolean },
): Promise<void> {
  const isQuiet =
    options.isQuiet ?? ((record: SeatRecord): boolean => isEnded(record) || isLedByDaemon(core, record));
  return new Promise((resolve) => {
    let timer: TimerId | undefined;
    const check = (isDeadline: boolean): void => {
      const isAllQuiet = core.deps.registry.live().every(isQuiet);
      if (!(isAllQuiet || isDeadline)) {
        return;
      }
      core.settleWaiters.delete(onChange);
      if (timer !== undefined && !isDeadline) {
        core.deps.clock.clearTimer(timer);
      }
      resolve();
    };
    const onChange = (): void => check(false);
    core.settleWaiters.add(onChange);
    timer = core.deps.clock.setTimer(options.deadlineMs, () => check(true));
    check(false);
  });
}

/**
 * Stamps every episode the previous run left open and no seat this daemon took over holds, each stamp
 * and its journal line in one transaction, so a crash part way leaves no episode ended without the line
 * that says so (08-repositories-and-storage.md, "Recovery at startup"). It runs after the takeover
 * (20-terminal-holder.md section 6.2). Returns how many it stamped.
 */
export function recoverOpenEpisodes(
  core: SeatCore,
  options: { readonly isPreviousRunGraceful: boolean },
): number {
  const cause = recoveryCauseOf(options.isPreviousRunGraceful);
  const current = new Set(core.deps.registry.live().map((record) => record.episode));
  return core.deps.storage.transaction(() => {
    const unheld = core.deps.episodes.listOpen().filter((episode) => !current.has(episode.id));
    const won = unheld.map((episode) => stampRecovered(core, { ...episode, cause }));
    return won.filter((isWinner) => isWinner).length;
  });
}

/**
 * Refuses new spawns, stamps and stops every seat, and waits for them to settle or the deadline.
 * Then it writes once more every terminal stamp whose write failed.
 */
export async function drainSeats(
  core: SeatCore,
  options: { readonly deadlineMs: number },
): Promise<{ readonly unsettled: number }> {
  core.isDraining = true;
  // Scope stops answer through the machine; the wait sees them settle, and the deadline bounds it.
  for (const record of core.deps.registry.live()) {
    const runtime = core.runtimes.get(record.seat);
    if (runtime !== undefined) {
      stampAndStop({ core, seat: record.seat, runtime }, record);
    }
  }
  await waitForSettled(core, { deadlineMs: options.deadlineMs });
  retryPendingStamps(core);
  return { unsettled: unsettledCount(core) };
}

/** The daemon's `EmergencyStop`: stamps every unsettled seat's open episode, first-stamp-wins. */
export function stampLiveSeats(core: SeatCore, reason: "faultTruncated"): void {
  for (const record of core.deps.registry.live()) {
    if (hasUnstampedEnd(record.state.kind)) {
      stamp(core, record, { reason, cause: undefined });
    }
  }
}

/** The daemon's `EmergencyStop`: SIGKILLs every leader and stops every scope, without waiting for any of it. */
export function killAllSeats(core: SeatCore): void {
  for (const record of core.deps.registry.live()) {
    emergencyStop(core, record);
  }
}
