import type { DeliveryOutcome, SeatEvent } from "./event.types.ts";
import type { SeatObserver } from "./seat-observer.port.ts";

const BYTES_PER_KIBIBYTE = 1024;
/** The legacy's per-observer byte cap, 512 KiB. */
const ATTACH_QUEUE_KIBIBYTES = 512;

function sizeOf(event: SeatEvent, shouldReceiveOutput: boolean): number {
  if (event.kind !== "output") {
    return 0;
  }
  if (shouldReceiveOutput) {
    return event.bytes.length;
  }
  return 0;
}

/**
 * A real observer with a real queue, the shape a connection's stream in `server/` has: it accepts
 * events until its byte or frame budget is passed, and at that point drops everything it had queued
 * and reports `overflow` (`server/SocketServer.kt:1263-1302`). The legacy caps are 512 KiB and 256
 * frames per attach observer (docs/agent-integration.md, limits).
 *
 * A subscriber's queue holds the payload-free notification the server encodes
 * (`server/SocketServer.kt:1229-1244`), so output costs it no bytes here either.
 *
 * `queued` is what the observer still owes its socket; `accepted` is every event it ever took, so a
 * test can see both what survived the drop and what arrived in which order.
 */
export interface MemoryObserver extends SeatObserver {
  /** What is waiting to be written. Emptied on overflow, and by `drain`. */
  readonly queued: readonly SeatEvent[];
  /** Every event this observer accepted, oldest first. */
  readonly accepted: readonly SeatEvent[];
  /** The socket wrote everything: the queue empties, as a `drain` callback would leave it. */
  drain(): void;
}

export interface MemoryObserverOptions {
  readonly shouldReceiveOutput: boolean;
  readonly maxQueuedBytes: number;
  readonly maxQueuedEvents: number;
}

export const ATTACH_OBSERVER_LIMITS = {
  maxQueuedBytes: ATTACH_QUEUE_KIBIBYTES * BYTES_PER_KIBIBYTE,
  maxQueuedEvents: 256,
} as const;

export function createMemoryObserver(options: MemoryObserverOptions): MemoryObserver {
  let queued: SeatEvent[] = [];
  const accepted: SeatEvent[] = [];
  let queuedBytes = 0;

  return {
    shouldReceiveOutput: options.shouldReceiveOutput,

    deliver: (event: SeatEvent): DeliveryOutcome => {
      const bytes = sizeOf(event, options.shouldReceiveOutput);
      const isOverBytes = queuedBytes + bytes > options.maxQueuedBytes;
      const isOverEvents = queued.length >= options.maxQueuedEvents;
      if (isOverBytes || isOverEvents) {
        queued = [];
        queuedBytes = 0;
        return "overflow";
      }
      queued.push(event);
      queuedBytes += bytes;
      accepted.push(event);
      return "queued";
    },

    drain: (): void => {
      queued = [];
      queuedBytes = 0;
    },

    get queued(): SeatEvent[] {
      return queued;
    },

    get accepted(): SeatEvent[] {
      return accepted;
    },
  };
}
