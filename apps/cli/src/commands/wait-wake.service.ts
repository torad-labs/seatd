import { ACTIVITY_WAIT_CAPABILITY } from "@seatd/protocol/verbs-messaging";
import { startRealTimer } from "../cli/delivery-wait.service.ts";
import type { SeatWaitCommand } from "../cli/wait-command.policy.ts";

/*
 * What wakes `seatd wait` between two status reads: an event from the seat, the periodic recheck, or the deadline.
 *
 * The seat's event stream is an async generator, and each `next()` on it queues one more read behind the ones not
 * yet answered. A read that lost a race to a timer is still owed the next event, so exactly one read is kept in
 * flight across wakeups (`EventPump.pending`) and is replaced only once it settles; a fresh read per wakeup would
 * leave the abandoned ones to swallow the events that follow, the seat's exit among them.
 */

/** The clock `seatd wait` reads and sleeps on, an edge a test may replace. */
interface WaitClock {
  now(): number;
  sleep(ms: number): { readonly done: Promise<void>; cancel(): void };
}

/** The seat's event stream, with the one read of it that is in flight. */
interface EventPump {
  readonly iterator: AsyncIterator<{ readonly kind: string }>;
  pending: Promise<EventStep> | undefined;
  closedReason: string | undefined;
}

type EventStep = "event" | "exit" | "closed";

/** `recheck`: read the status again. */
type WakeSignal = "recheck" | "timeout" | "closed";

interface WakeOptions {
  readonly clock: WaitClock;
  readonly deadlineMs: number | undefined;
  /** How long to wait for an event before reading the status anyway; undefined waits on events alone. */
  readonly recheckMs: number | undefined;
  /** How long a burst of events is absorbed before the one status read it earns. */
  readonly coalesceMs: number;
}

const SYSTEM_WAIT_CLOCK: WaitClock = {
  now: (): number => performance.now(),
  sleep: (ms: number): { readonly done: Promise<void>; cancel(): void } => {
    const timer = startRealTimer(ms);
    return { done: timer.expired, cancel: timer.stop };
  },
};

function describeCloseError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.length > 0) {
    return error;
  }
  return "event stream closed unexpectedly";
}

function pumpOf(iterator: AsyncIterator<{ readonly kind: string }>): EventPump {
  return { iterator, pending: undefined, closedReason: undefined };
}

function stepOf(result: IteratorResult<{ readonly kind: string }>): EventStep {
  if (result.done === true) {
    return "closed";
  }
  if (result.value.kind === "exit") {
    return "exit";
  }
  return "event";
}

/** The read in flight, or a new one when the last has settled. */
function nextStep(pump: EventPump): Promise<EventStep> {
  if (pump.pending !== undefined) {
    return pump.pending;
  }
  const step = pump.iterator.next().then(
    (result): EventStep => {
      pump.pending = undefined;
      return stepOf(result);
    },
    (error: unknown): "closed" => {
      pump.pending = undefined;
      pump.closedReason = describeCloseError(error);
      return "closed";
    },
  );
  pump.pending = step;
  return step;
}

async function stepBefore(
  pump: EventPump,
  options: { readonly clock: WaitClock; readonly atMs: number | undefined },
): Promise<EventStep | "timer"> {
  const step = nextStep(pump);
  if (options.atMs === undefined) {
    return await step;
  }
  const sleeping = options.clock.sleep(Math.max(0, options.atMs - options.clock.now()));
  try {
    return await Promise.race([step, sleeping.done.then((): "timer" => "timer")]);
  } finally {
    sleeping.cancel();
  }
}

/**
 * The steps of the stream until `untilMs`. The clock is read before each step, not only raced against it: events
 * already queued settle ahead of any timer, so a long burst would otherwise never let the timer win.
 */
function stepsUntil(
  pump: EventPump,
  options: { readonly clock: WaitClock; readonly untilMs: number },
): AsyncIterable<EventStep | "timer"> {
  const next = async (): Promise<IteratorResult<EventStep | "timer", undefined>> => {
    if (options.clock.now() >= options.untilMs) {
      return { done: true, value: undefined };
    }
    return { done: false, value: await stepBefore(pump, { clock: options.clock, atMs: options.untilMs }) };
  };
  return { [Symbol.asyncIterator]: (): AsyncIterator<EventStep | "timer", undefined> => ({ next }) };
}

/** Takes every event of a burst until `untilMs`, so a stream of output earns one status read, not one per chunk. */
async function absorbBurst(
  pump: EventPump,
  options: { readonly clock: WaitClock; readonly untilMs: number },
): Promise<"recheck" | "closed"> {
  for await (const step of stepsUntil(pump, options)) {
    if (step === "closed") {
      return "closed";
    }
    if (step !== "event") {
      return "recheck";
    }
  }
  return "recheck";
}

function earliestOf(first: number | undefined, second: number | undefined): number | undefined {
  if (first === undefined) {
    return second;
  }
  if (second === undefined) {
    return first;
  }
  return Math.min(first, second);
}

async function nextWake(pump: EventPump, options: WakeOptions): Promise<WakeSignal> {
  const { clock, deadlineMs } = options;
  const isPastDeadline = (): boolean => deadlineMs !== undefined && clock.now() >= deadlineMs;
  if (isPastDeadline()) {
    return "timeout";
  }
  let recheckAtMs: number | undefined;
  if (options.recheckMs !== undefined) {
    recheckAtMs = clock.now() + options.recheckMs;
  }
  const step = await stepBefore(pump, { clock, atMs: earliestOf(deadlineMs, recheckAtMs) });
  if (step === "closed") {
    return "closed";
  }
  if (step === "timer" && isPastDeadline()) {
    return "timeout";
  }
  if (step !== "event") {
    return "recheck";
  }
  const untilMs = earliestOf(deadlineMs, clock.now() + options.coalesceMs) ?? clock.now();
  return await absorbBurst(pump, { clock, untilMs });
}

/** Every wake, one after another, for as long as the caller reads them. */
function wakeSignals(pump: EventPump, options: WakeOptions): AsyncIterable<WakeSignal> {
  const next = async (): Promise<IteratorResult<WakeSignal, undefined>> => ({
    done: false,
    value: await nextWake(pump, options),
  });
  return { [Symbol.asyncIterator]: (): AsyncIterator<WakeSignal, undefined> => ({ next }) };
}

/**
 * Lets go of the stream. With a read still in flight the generator cannot return until that read settles, which
 * happens when the client closes, so the return is then left to finish on its own rather than awaited.
 */
async function releasePump(pump: EventPump): Promise<void> {
  const returning = pump.iterator.return?.();
  if (pump.pending === undefined && returning !== undefined) {
    await returning;
  }
}

const STATUS_RECHECK_MS = 2500;

/** Only older daemons can change the assessment without notifying a subscriber. */
export function wakePolicy(
  command: SeatWaitCommand,
  capabilities: readonly string[],
): {
  subscribeOptions: { shouldWatchActivity?: boolean; silentForMs?: number };
  recheckMs: number | undefined;
} {
  const needsActivity = command.until.some((state) => state !== "dead" && state !== "silent");
  const shouldWatchActivity = needsActivity && capabilities.includes(ACTIVITY_WAIT_CAPABILITY);
  let recheckMs: number | undefined;
  if (needsActivity && !shouldWatchActivity) {
    recheckMs = STATUS_RECHECK_MS;
  }
  return {
    recheckMs,
    subscribeOptions: {
      ...(command.silentForMs !== undefined && { silentForMs: command.silentForMs }),
      ...(shouldWatchActivity && { shouldWatchActivity }),
    },
  };
}

export type { EventPump, WaitClock, WakeOptions, WakeSignal };
export { pumpOf, releasePump, SYSTEM_WAIT_CLOCK, wakeSignals };
