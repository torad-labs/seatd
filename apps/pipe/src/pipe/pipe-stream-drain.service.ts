import { describeError } from "./pipe-relay-framing.policy.ts";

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
  readonly triggered: Promise<number>;
  trigger(graceMs: number): void;
}

/** Creates a one-shot trigger that switches a running stream read into bounded post-exit drain mode. */
function createDrainTrigger(): DrainTrigger {
  const deferred = Promise.withResolvers<number>();
  let hasTriggered = false;
  return {
    triggered: deferred.promise,
    trigger: (graceMs: number): void => {
      if (!hasTriggered) {
        hasTriggered = true;
        deferred.resolve(graceMs);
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

async function readWithGrace(
  pending: Promise<IteratorResult<Uint8Array>>,
  graceMs: number,
): Promise<ReadOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ReadOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: "timedOut" });
    }, graceMs);
  });
  try {
    return await Promise.race([pending.then(toReadOutcome), timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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
  type RaceEntry =
    | { readonly kind: "read"; readonly result: IteratorResult<Uint8Array> }
    | { readonly kind: "drain"; readonly graceMs: number };
  const winner = await Promise.race([
    pending.then((result): RaceEntry => ({ kind: "read", result })),
    drain.triggered.then((graceMs): RaceEntry => ({ kind: "drain", graceMs })),
  ]);
  if (winner.kind === "drain") {
    state.drainGraceMs = winner.graceMs;
    return await readWithGrace(pending, winner.graceMs);
  }
  return toReadOutcome(winner.result);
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
    await options.onChunk(outcome.value);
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
export { createDrainTrigger, raceWithTimeout, readStreamWithDrain, runUntilDone };
