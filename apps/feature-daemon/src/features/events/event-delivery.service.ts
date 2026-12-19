import type { Logger } from "#kernel/logger.port.ts";
import type { ReplayRing, ScopedSeatEvent, SeatEvent } from "./event.types.ts";
import type { ScopedSeatObserver, SeatObserver } from "./seat-observer.port.ts";

interface EventRegistration {
  /**
   * This observer's queued output was dropped and it has been told once. It receives no output
   * until `observerDrained` reports its queue drained; every other event still reaches it.
   */
  isDiverged: boolean;
}

interface EventChannel extends ReplayRing {
  /** Insertion-ordered, so every observer sees events in the order the legacy delivers them. */
  readonly registrations: Map<SeatObserver, EventRegistration>;
  hasExited: boolean;
}

function deliverToScopedObserver(
  observer: ScopedSeatObserver,
  target: EventRegistration,
  options: {
    readonly event: ScopedSeatEvent;
    nextSeq(): number;
    readonly logger: Logger | undefined;
  },
): void {
  const { event, nextSeq, logger } = options;
  if ((event.kind === "output" || event.kind === "activity") && target.isDiverged) {
    return;
  }
  let outcome: ReturnType<ScopedSeatObserver["deliver"]>;
  try {
    outcome = observer.deliver(event);
  } catch (error) {
    logger?.error("a scoped event observer threw during delivery", {
      seat: event.seat,
      eventKind: event.kind,
      error,
    });
    return;
  }
  if (outcome === "overflow") {
    if (target.isDiverged) {
      return;
    }
    target.isDiverged = true;
    try {
      observer.deliver({
        kind: "diverged",
        seat: event.seat,
        seq: nextSeq(),
        activity: event.activity,
        group: event.group,
        pid: event.pid,
        isPipe: event.isPipe,
      });
    } catch (error) {
      logger?.error("a scoped event observer threw on diverged notice", {
        seat: event.seat,
        error,
      });
    }
  }
}

/** Delivers one event to one observer, isolating any throw so healthy observers keep receiving events. */
export function deliverToObserver(
  observer: SeatObserver,
  target: EventRegistration,
  options: { readonly event: SeatEvent; readonly logger: Logger | undefined },
): void {
  const { event, logger } = options;
  if (event.kind === "output" && target.isDiverged) {
    return;
  }
  let outcome: ReturnType<SeatObserver["deliver"]>;
  try {
    outcome = observer.deliver(event);
  } catch (error) {
    logger?.error("a seat event observer threw during delivery", {
      seat: event.seat,
      eventKind: event.kind,
      error,
    });
    return;
  }
  if (outcome === "overflow") {
    if (target.isDiverged) {
      return;
    }
    target.isDiverged = true;
    try {
      observer.deliver({ kind: "diverged", seat: event.seat });
    } catch (error) {
      logger?.error("a seat event observer threw on diverged notice", {
        seat: event.seat,
        error,
      });
    }
  }
}

export function fanOutEvent(
  channel: EventChannel,
  event: SeatEvent,
  options: { readonly logger: Logger | undefined },
): void {
  for (const [observer, target] of [...channel.registrations]) {
    deliverToObserver(observer, target, { event, logger: options.logger });
  }
}

export type { EventChannel, EventRegistration };
export function fanOutScopedEvent(
  registrations: ReadonlyMap<ScopedSeatObserver, EventRegistration>,
  event: ScopedSeatEvent,
  options: { nextSeq(): number; readonly logger: Logger | undefined },
): void {
  for (const [observer, target] of [...registrations]) {
    deliverToScopedObserver(observer, target, { event, nextSeq: options.nextSeq, logger: options.logger });
  }
}
