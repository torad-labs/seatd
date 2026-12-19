import { describeError } from "./pipe-relay-framing.policy.ts";
import { SYSTEM_TIMER } from "./pipe-timer.service.ts";

/*
 * Bounded stream draining and iterative async loop helpers for `seatd-pipe`:
 * - `runUntilDone` runs sequential async steps with O(1) memory and stack without awaiting inside a loop.
 * - `readStreamWithDrain` pumps an `AsyncIterable<Uint8Array>` with full write backpressure and, once
 *   draining is triggered (e.g. after child exit), enforces a per-read idle grace timeout so a lingering
 *   grandchild holding stdout open cannot deadlock model switches or exit while normal output bursts drain whole.
 */

type LoopStep<State> = { readonly kind: "continue"; readonly next: State } | { readonly kind: "done" };

/** Drives an iterative async state machine with constant stack and heap usage. */
function runUntilDone<State>(
  initial: State,
  step: (state: State) => Promise<LoopStep<State>>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const iterate = (current: State): void => {
      void step(current).then(
        (outcome) => {
          if (outcome.kind === "done") {
            resolve();
            return;
          }
          iterate(outcome.next);
        },
        (error: unknown) => {
          reject(error);
        },
      );
    };
    iterate(initial);
  });
}

interface DrainTrigger {
  /** Remove the waiter as soon as its read completes, rather than retaining every lost race until exit. */
  listen(wake: (ms: number) => void): () => void;
  trigger(graceMs: number): void;
}

/** Creates a one-shot trigger that switches a running stream read into bounded post-exit drain mode. */
function createDrainTrigger(): DrainTrigger {
  const waiters = new Set<(ms: number) => void>();
  let grace: number | undefined;
  return {
    listen(wake: (ms: number) => void): () => void {
      if (grace === undefined) {
        waiters.add(wake);
      } else {
        wake(grace);
      }
      return (): void => {
        waiters.delete(wake);
      };
    },
    trigger(graceMs: number): void {
      if (grace === undefined) {
        grace = graceMs;
        for (const wake of waiters) {
          wake(graceMs);
        }
        waiters.clear();
      }
    },
  };
}

type ReadOutcome =
  | { readonly kind: "chunk"; readonly value: Uint8Array }
  | { readonly kind: "done" }
  | { readonly kind: "timedOut" };

function toReadOutcome(result: IteratorResult<Uint8Array>): ReadOutcome {
  if (result.done === true) {
    return { kind: "done" };
  }
  return { kind: "chunk", value: result.value };
}

const GRACE_TICK_MS = 100;

type PendingState<Value> =
  | { readonly kind: "value"; readonly value: Value }
  | { readonly kind: "error"; readonly error: unknown };

function watchPending<Value>(pending: Promise<Value>): {
  tick(after: (ms: number, fire: () => void) => () => void, ms: number): Promise<TimeoutOutcome<Value>>;
} {
  let settled: PendingState<Value> | undefined;
  let notify: (() => void) | undefined;
  pending.then(
    (value) => {
      settled = { kind: "value", value };
      notify?.();
    },
    (error: unknown) => {
      settled = { kind: "error", error };
      notify?.();
    },
  );
  return {
    tick(
      after: (delayMs: number, fire: () => void) => () => void,
      ms: number,
    ): Promise<TimeoutOutcome<Value>> {
      if (settled !== undefined) {
        if (settled.kind === "error") {
          return Promise.reject(settled.error);
        }
        return Promise.resolve({ kind: "value", value: settled.value });
      }
      const wait = Promise.withResolvers<TimeoutOutcome<Value>>();
      const cancel = after(Math.max(0, ms), () => {
        notify = undefined;
        wait.resolve({ kind: "timeout" });
      });
      notify = (): void => {
        cancel();
        notify = undefined;
        if (settled?.kind === "error") {
          wait.reject(settled.error);
          return;
        }
        if (settled?.kind === "value") {
          wait.resolve({ kind: "value", value: settled.value });
        }
      };
      return wait.promise;
    },
  };
}

/**
 * Waits for `pending` in `wait.tickMs` steps, attaching one reaction to `pending` so long silent waits do not
 * accumulate listeners. Once `patience.waitedMs` reaches `wait.graceMs`, one more silent tick confirms the
 * timeout so input that arrived during an event-loop stall is not dropped on the first expired timer.
 */
async function readWithTicks<Value>(
  pending: Promise<Value>,
  patience: { waitedMs: number },
  wait: {
    readonly graceMs: number;
    readonly tickMs: number;
    after(milliseconds: number, fire: () => void): () => void;
  },
): Promise<TimeoutOutcome<Value>> {
  const watched = watchPending(pending);
  let result: TimeoutOutcome<Value> = { kind: "timeout" };
  await runUntilDone(undefined, async () => {
    const outcome = await watched.tick(wait.after, wait.tickMs);
    if (outcome.kind === "value") {
      result = outcome;
      return { kind: "done" };
    }
    patience.waitedMs += wait.tickMs;
    if (patience.waitedMs < wait.graceMs) {
      return { kind: "continue", next: undefined };
    }
    result = await watched.tick(wait.after, wait.tickMs);
    return { kind: "done" };
  });
  return result;
}

async function readWithGrace(
  pending: Promise<IteratorResult<Uint8Array>>,
  graceMs: number,
): Promise<ReadOutcome> {
  const outcome = await readWithTicks(
    pending,
    { waitedMs: 0 },
    {
      graceMs,
      tickMs: Math.min(GRACE_TICK_MS, Math.max(0, graceMs)),
      after: SYSTEM_TIMER.after,
    },
  );
  if (outcome.kind === "timeout") {
    return { kind: "timedOut" };
  }
  return toReadOutcome(outcome.value);
}

async function nextReadOutcome(
  iterator: AsyncIterator<Uint8Array>,
  drain: DrainTrigger | undefined,
  state: { drainGraceMs: number | undefined },
): Promise<ReadOutcome> {
  const pending = iterator.next();
  if (state.drainGraceMs !== undefined) {
    return await readWithGrace(pending, state.drainGraceMs);
  }
  if (drain === undefined) {
    return toReadOutcome(await pending);
  }
  const closing = Promise.withResolvers<number>();
  const release = drain.listen(closing.resolve);
  try {
    const winner = await Promise.race([pending, closing.promise]);
    if (typeof winner === "number") {
      state.drainGraceMs = winner;
      return await readWithGrace(pending, winner);
    }
    return toReadOutcome(winner);
  } finally {
    release();
  }
}

function cancelIterator(
  iterator: AsyncIterator<Uint8Array>,
  onError: ((line: string) => void) | undefined,
): void {
  if (iterator.return === undefined) {
    return;
  }
  const cancelled = Promise.resolve(iterator.return());
  void cancelled.catch((error: unknown) => {
    onError?.(`seatd-pipe: child stdout reader cancel failed: ${describeError(error)}`);
  });
}

/** Reads `source` sequentially, awaiting `onChunk` for backpressure and honoring `drain` idle grace after exit. */
async function readStreamWithDrain(
  source: AsyncIterable<Uint8Array>,
  options: {
    onChunk(chunk: Uint8Array): Promise<void>;
    readonly drain?: DrainTrigger | undefined;
    readonly onError?: ((line: string) => void) | undefined;
  },
): Promise<void> {
  const iterator = source[Symbol.asyncIterator]();
  const state: { drainGraceMs: number | undefined } = { drainGraceMs: undefined };
  await runUntilDone(undefined, async (): Promise<LoopStep<undefined>> => {
    const outcome = await nextReadOutcome(iterator, options.drain, state);
    if (outcome.kind === "done") {
      return { kind: "done" };
    }
    if (outcome.kind === "timedOut") {
      cancelIterator(iterator, options.onError);
      return { kind: "done" };
    }
    try {
      await options.onChunk(outcome.value);
    } catch (error) {
      // An abandoned but still open read end can leave a live writer stuck on a full pipe.
      cancelIterator(iterator, options.onError);
      throw error;
    }
    return { kind: "continue", next: undefined };
  });
}

type TimeoutOutcome<Value> = { readonly kind: "value"; readonly value: Value } | { readonly kind: "timeout" };

/** Races `pending` against a bounded timeout, tracking the timer in `activeTimers` for cleanup on stop. */
async function raceWithTimeout<Value>(
  pending: Promise<Value>,
  timeoutMs: number,
  activeTimers?: Set<ReturnType<typeof setTimeout>>,
): Promise<TimeoutOutcome<Value>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TimeoutOutcome<Value>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: "timeout" });
    }, timeoutMs);
    activeTimers?.add(timer);
  });
  try {
    return await Promise.race([
      pending.then((value): TimeoutOutcome<Value> => ({ kind: "value", value })),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
      activeTimers?.delete(timer);
    }
  }
}

export type { DrainTrigger, LoopStep, TimeoutOutcome };
export { createDrainTrigger, raceWithTimeout, readStreamWithDrain, readWithTicks, runUntilDone };
