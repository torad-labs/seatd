import type { EpisodeId } from "#kernel/episode-id.ts";
import { EPISODE_END_NAMES, type EpisodeEnd, type SeatRecord } from "./seat.types.ts";
import { appendJournal, type DecidedStamp, type SeatCore } from "./seat-core.service.ts";
import { exitOf } from "./seat-state-view.policy.ts";

/** How long a terminal stamp whose write failed waits before the timer writes it again. */
const STAMP_RETRY_DELAY_MS = 5000;

/** What one pass over the pending stamps found: the episodes that failed again, and the last error. */
interface RetryOutcome {
  readonly failed: EpisodeId[];
  lastError: unknown;
}

/** Writes one stamp and the journal lines that describe it in one transaction. Returns whether it won. */
function writeStamp(core: SeatCore, decided: DecidedStamp): boolean {
  const { seat, episode, terminal } = decided;
  const { deps } = core;
  return deps.storage.transaction(() => {
    if (!deps.episodes.stampTerminal(episode, terminal)) {
      return false;
    }
    appendJournal(core, "episode_terminated", {
      seat,
      episode,
      body: { reason: EPISODE_END_NAMES[terminal.reason] },
    });
    if (terminal.cause !== undefined) {
      appendJournal(core, "episode_truncation_cause", {
        seat,
        episode,
        body: {
          cause: terminal.cause,
          exitCode: terminal.exit?.code ?? null,
          signal: terminal.exit?.signal ?? null,
        },
      });
    }
    return true;
  });
}

function armStampRetry(core: SeatCore): void {
  core.stampRetry ??= core.deps.clock.setTimer(STAMP_RETRY_DELAY_MS, () => {
    core.stampRetry = undefined;
    retryPendingStamps(core);
  });
}

function retryOneStamp(core: SeatCore, decided: DecidedStamp, outcome: RetryOutcome): void {
  try {
    writeStamp(core, decided);
  } catch (stampError) {
    outcome.failed.push(decided.episode);
    outcome.lastError = stampError;
    return;
  }
  core.pendingStamps.delete(decided.episode);
  core.deps.logger.info("a pending episode stamp was written", {
    seat: decided.seat,
    episode: decided.episode,
    reason: decided.terminal.reason,
  });
}

/**
 * Writes a stamp the service decided. The first decided stamp wins: one already won, written or
 * still waiting to be written, beats every later stamp of its episode, and no later one is even
 * tried, so a later write that fails cannot replace the end the episode already has. A write that
 * throws was undone whole, so the stamp is kept pending rather than forgotten, and it counts as
 * won. Never throws.
 */
function decideStamp(core: SeatCore, decided: DecidedStamp): boolean {
  retryPendingStamps(core);
  if (core.winningEnds.has(decided.episode) || core.pendingStamps.has(decided.episode)) {
    return false;
  }
  try {
    const isWon = writeStamp(core, decided);
    if (isWon) {
      core.winningEnds.set(decided.episode, decided.terminal.reason);
    }
    return isWon;
  } catch (stampError) {
    core.pendingStamps.set(decided.episode, decided);
    core.winningEnds.set(decided.episode, decided.terminal.reason);
    core.deps.logger.error("episode terminal stamp failed; it waits to be written", {
      seat: decided.seat,
      episode: decided.episode,
      reason: decided.terminal.reason,
      stampError: String(stampError),
    });
    armStampRetry(core);
    return true;
  }
}

/** Writes every pending stamp again, oldest first. Those that fail again wait for the timer. */
export function retryPendingStamps(core: SeatCore): void {
  const outcome: RetryOutcome = { failed: [], lastError: undefined };
  for (const decided of [...core.pendingStamps.values()]) {
    retryOneStamp(core, decided, outcome);
  }
  if (outcome.failed.length > 0) {
    core.deps.logger.warn("pending episode stamps failed again; they wait to be written", {
      episodes: outcome.failed,
      stampError: String(outcome.lastError),
    });
    armStampRetry(core);
    return;
  }
  if (core.stampRetry !== undefined) {
    core.deps.clock.clearTimer(core.stampRetry);
    core.stampRetry = undefined;
  }
}

export function stamp(
  core: SeatCore,
  record: SeatRecord,
  stampEnd: { reason: EpisodeEnd; cause: string | undefined },
): void {
  if (record.episode === undefined) {
    return;
  }
  // Durable bookkeeping never gates teardown: on every path that stamps, the kill lifecycle,
  // scope stops and token revocation run after it, and a storage outage that began after the
  // episode opened would otherwise strand a live child (`server/Dispatch.kt:688-696` stops the
  // child on post-launch failure). A stamp whose write fails waits to be written again, and
  // cleanup proceeds either way.
  decideStamp(core, {
    seat: record.seat,
    episode: record.episode,
    terminal: {
      reason: stampEnd.reason,
      at: core.deps.clock.now(),
      exit: exitOf(record.state),
      cause: stampEnd.cause,
    },
  });
}

/**
 * How the generation's episode ended, by the stamp that won, and forgets it: the exit is published
 * once. The machine stamps before it publishes the exit, so a published exit with an episode always
 * has one. Undefined for a generation with no episode.
 */
export function takeWinningEnd(core: SeatCore, record: SeatRecord): string | undefined {
  const { episode } = record;
  if (episode === undefined) {
    return undefined;
  }
  const end = core.winningEnds.get(episode);
  core.winningEnds.delete(episode);
  if (end === undefined) {
    return undefined;
  }
  return EPISODE_END_NAMES[end];
}

/**
 * A connection that spawned an episode lost it: the stamp it gets, if the episode is still open. A
 * daemon handing its seats to the terminal holder closes every connection on its way out, and the
 * seats run on for the next daemon, so a handover stamps none (20-terminal-holder.md section 6.3).
 */
export function stampOwnershipLost(core: SeatCore, episode: EpisodeId): boolean {
  if (core.isHandingOver) {
    return false;
  }
  const stored = core.deps.episodes.get(episode);
  if (stored === undefined || stored.terminal !== undefined) {
    return false;
  }
  return decideStamp(core, {
    seat: stored.seat,
    episode,
    terminal: { reason: "faultTruncated", at: core.deps.clock.now(), exit: undefined, cause: undefined },
  });
}
