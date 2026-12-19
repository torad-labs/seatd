/*
 * The clock that `seatd-pipe`'s control commands bound their waits by: the time now and a one-shot timer. It is the
 * one edge their tests put a manual clock in place of.
 */

interface PipeTimer {
  now(): number;
  /** A monotonic reading in milliseconds for elapsed deadlines, unaffected by wall-clock changes. */
  monotonicNow(): number;
  /** Calls `fire` once after `milliseconds`; the function it returns cancels that. */
  after(milliseconds: number, fire: () => void): () => void;
}

type Bounded<Value> = { readonly kind: "value"; readonly value: Value } | { readonly kind: "timeout" };

const SYSTEM_TIMER: PipeTimer = {
  now: (): number => Date.now(),
  monotonicNow: (): number => performance.now(),
  after: (milliseconds: number, fire: () => void): (() => void) => {
    const timer = setTimeout(fire, milliseconds);
    return (): void => clearTimeout(timer);
  },
};

/** `work`'s value, or a timeout once `milliseconds` pass first; `cancels` holds the timer while it runs, for a stop. */
async function within<Value>(
  timer: PipeTimer,
  work: Promise<Value>,
  options: { readonly milliseconds: number; readonly cancels?: Set<() => void> | undefined },
): Promise<Bounded<Value>> {
  const timedOut = Promise.withResolvers<Bounded<Value>>();
  const cancel = timer.after(Math.max(0, options.milliseconds), () => timedOut.resolve({ kind: "timeout" }));
  options.cancels?.add(cancel);
  try {
    return await Promise.race([
      work.then((value): Bounded<Value> => ({ kind: "value", value })),
      timedOut.promise,
    ]);
  } finally {
    cancel();
    options.cancels?.delete(cancel);
  }
}

export type { PipeTimer };
export { SYSTEM_TIMER, within };
