import type { TranscriptWatch } from "../adapters/agy-state/agy-state.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type { WatchState } from "./acp-subagent-watch.types.ts";

/*
 * What wakes a subagent watcher (`acp-subagent-watch.adapter.ts`) to read: its clock, the half-second one that
 * searches and tails or the slow backstop it runs on while a watch holds, and the watch that tells of the followed
 * transcript's writes.
 */

interface WatchClock {
  stopTimer(): void;
  /** Runs the clock at its own interval. */
  startTimer(): void;
  /** Runs the clock at the backstop's interval. */
  backstopTimer(): void;
}

function createWatchClock(
  intervals: { readonly pollMs: number; readonly backstopMs: number },
  tick: () => void,
): WatchClock {
  let timer: ReturnType<typeof setInterval> | undefined;
  let timerMs: number | undefined;
  const stopTimer = (): void => {
    clearInterval(timer);
    timer = undefined;
    timerMs = undefined;
  };
  const runTimer = (everyMs: number): void => {
    if (timer === undefined || timerMs !== everyMs) {
      stopTimer();
      timerMs = everyMs;
      timer = setInterval(tick, everyMs);
    }
  };
  return {
    stopTimer,
    startTimer: (): void => runTimer(intervals.pollMs),
    backstopTimer: (): void => runTimer(intervals.backstopMs),
  };
}

function closeTranscriptWatch(state: WatchState): void {
  state.transcriptWatch?.close();
  state.transcriptWatch = undefined;
}

/** Tails the followed conversation when `agy` writes it, in place of the clock, where the host can tell of writes. */
async function watchFollowed(
  state: WatchState,
  options: { readonly id: string; readonly epoch: number; wake(): void },
): Promise<void> {
  if (!state.canSeeWrites || state.transcriptWatch !== undefined) {
    return;
  }
  let hasEnded = false;
  let transcriptWatch: TranscriptWatch | undefined;
  try {
    transcriptWatch = await state.agy.watchTranscript(options.id, {
      onEvent: (): void => options.wake(),
      // Only this watch's own end, while it is the one held, brings the clock back.
      onError: (): void => {
        hasEnded = true;
        if (state.transcriptWatch === transcriptWatch && transcriptWatch !== undefined) {
          closeTranscriptWatch(state);
          state.startTimer();
          options.wake();
        }
      },
    });
  } catch (error: unknown) {
    // No watch: the clock goes on, and the tail after this still reads. Said once, not on every tick.
    if (!state.hasWarnedOfWatch) {
      state.hasWarnedOfWatch = true;
      process.stderr.write(
        `seatd-pipe: cannot watch subagent transcript ${options.id}: ${describeError(error)}\n`,
      );
    }
    return;
  }
  const isStale = hasEnded || state.isStopped || state.generation !== options.epoch;
  if (isStale || state.transcriptWatch !== undefined) {
    transcriptWatch?.close();
    return;
  }
  if (transcriptWatch !== undefined) {
    state.transcriptWatch = transcriptWatch;
    state.backstopTimer();
  }
}

export { closeTranscriptWatch, createWatchClock, watchFollowed };
