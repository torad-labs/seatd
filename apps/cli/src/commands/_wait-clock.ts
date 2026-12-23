import type { WaitClock } from "./wait-wake.service.ts";

/**
 * A clock that moves only when the test fires its next sleep, so a recheck or a burst window ends exactly when the
 * test says and never by itself.
 */
interface ManualClock {
  readonly clock: WaitClock;
  /** Resolves when a new sleep starts, ignoring any timer already running. */
  nextSleep(): Promise<void>;
  /** Waits until the command sleeps, then ends that sleep. */
  fireNextSleep(): Promise<void>;
  /** Moves the clock on without ending any sleep, as a process that was not scheduled for a while sees time. */
  advance(ms: number): void;
  sleeping(): number;
  /** How many sleeps the command has started, ended or cancelled ones too. */
  started(): number;
}

function manualClock(): ManualClock {
  let nowMs = 0;
  let started = Promise.withResolvers<void>();
  const startedSleeps: number[] = [];
  const sleepers = new Set<{ readonly atMs: number; wake(): void }>();
  const clock: WaitClock = {
    now: (): number => nowMs,
    sleep: (ms: number): { readonly done: Promise<void>; cancel(): void } => {
      const slept = Promise.withResolvers<undefined>();
      const sleeper = { atMs: nowMs + ms, wake: (): void => slept.resolve(undefined) };
      sleepers.add(sleeper);
      startedSleeps.push(ms);
      started.resolve();
      started = Promise.withResolvers<void>();
      return {
        done: slept.promise,
        cancel: (): void => {
          sleepers.delete(sleeper);
        },
      };
    },
  };
  const fireNextSleep = async (): Promise<void> => {
    while (sleepers.size === 0) {
      await Bun.sleep(1);
    }
    const [next] = [...sleepers].sort((left, right) => left.atMs - right.atMs);
    if (next !== undefined) {
      sleepers.delete(next);
      nowMs = Math.max(nowMs, next.atMs);
      next.wake();
    }
  };
  const advance = (ms: number): void => {
    nowMs += ms;
  };
  return {
    clock,
    nextSleep: (): Promise<void> => started.promise,
    fireNextSleep,
    advance,
    sleeping: (): number => sleepers.size,
    started: (): number => startedSleeps.length,
  };
}

export type { ManualClock };
export { manualClock };
