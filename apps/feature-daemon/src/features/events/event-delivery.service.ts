import type { Logger } from "#kernel/logger.port.ts";
import type { ReplayRing, SeatEvent } from "./event.types.ts";
import type { SeatObserver } from "./seat-observer.port.ts";

export interface EventRegistration {
  /**
   * This observer's queued output was dropped and it has been told once. It receives no output
   * until `observerDrained` reports its queue drained; every other event still reaches it.
   */
  isDiverged: boolean;
}

export interface EventChannel extends ReplayRing {
  /** Insertion-ordered, so every observer sees events in the order the legacy delivers them. */
  readonly registrations: Map<SeatObserver, EventRegistration>;
  hasExited: boolean;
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
