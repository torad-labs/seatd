import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ReplayRing,
  ScopedEventActivity,
  ScopedSeatEvent,
  ScopedWantedKind,
  SeatEvent,
} from "./event.types.ts";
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

interface PendingDiverged {
  readonly observer: ScopedSeatObserver;
  readonly event: ScopedSeatEvent;
}

function deliverToScopedObserver(
  observer: ScopedSeatObserver,
  target: EventRegistration,
  options: {
    readonly event: ScopedSeatEvent;
    readonly logger: Logger | undefined;
  },
  pending: PendingDiverged[],
): void {
  const { event, logger } = options;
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
  if (outcome === "overflow" && !target.isDiverged) {
    target.isDiverged = true;
    pending.push({ observer, event });
  }
}

/** What the hub keeps of its subscribers, as far as choosing an event's targets goes. */
interface ScopedTargets {
  readonly registrations: ReadonlyMap<ScopedSeatObserver, EventRegistration>;
  /** Subscribers that name the kinds they want; with none, every subscriber wants every kind. */
  readonly narrowingObservers: number;
}

/** The diverged notices of one fan-out, once the original event has been offered to every observer. */
function deliverDivergedNotices(
  pending: readonly PendingDiverged[],
  options: { nextSeq(): number; readonly logger: Logger | undefined },
): void {
  for (const { observer, event } of pending) {
    try {
      observer.deliver({
        kind: "diverged",
        seat: event.seat,
        seq: options.nextSeq(),
        activity: event.activity,
        group: event.group,
        requester: event.requester,
        pid: event.pid,
        isPipe: event.isPipe,
      });
    } catch (error) {
      options.logger?.error("a scoped event observer threw on diverged notice", {
        seat: event.seat,
        error,
      });
    }
  }
}

function shouldDeliverEvent(observer: SeatObserver, event: SeatEvent): boolean {
  const wanted = observer.wantedEvents;
  if (event.kind === "activity") {
    if (observer.shouldWatchActivity !== true) {
      return false;
    }
    return wanted === undefined || wanted.has("activity") || wanted.has(event.activity);
  }
  if (event.kind === "output") {
    return wanted === undefined || wanted.has("output");
  }
  if (event.kind === "screenHashChange") {
    return wanted === undefined || wanted.has("screen-hash-change");
  }
  return true;
}

/** Delivers one event to one observer, isolating any throw so healthy observers keep receiving events. */
export function deliverToObserver(
  observer: SeatObserver,
  target: EventRegistration,
  options: { readonly event: SeatEvent; readonly logger: Logger | undefined },
): void {
  const { event, logger } = options;
  if (!shouldDeliverEvent(observer, event)) {
    return;
  }
  if ((event.kind === "activity" || event.kind === "output") && target.isDiverged) {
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

/*
 * Which subscribers one event is for. An event no subscriber wants is never numbered and its seat's metadata never
 * read, so this is asked before the event is built, not as it is handed over.
 */

/** The subscribers that want `kind`. */
export function wantingKind(
  state: ScopedTargets,
  kind: ScopedWantedKind,
): ReadonlyMap<ScopedSeatObserver, EventRegistration> {
  if (state.narrowingObservers === 0) {
    return state.registrations;
  }
  const wanted = new Map<ScopedSeatObserver, EventRegistration>();
  for (const [observer, registration] of state.registrations) {
    if (observer.kinds === undefined || observer.kinds.has(kind)) {
      wanted.set(observer, registration);
    }
  }
  return wanted;
}

/** Of those, the ones that asked for the assessed state. */
export function assessedAmong(
  targets: ReadonlyMap<ScopedSeatObserver, EventRegistration>,
): ReadonlyMap<ScopedSeatObserver, EventRegistration> {
  const asked = new Map<ScopedSeatObserver, EventRegistration>();
  for (const [observer, registration] of targets) {
    if (observer.takesAssessed === true) {
      asked.set(observer, registration);
    }
  }
  return asked;
}

export type { EventChannel, EventRegistration };
export function fanOutScopedEvent(
  registrations: ReadonlyMap<ScopedSeatObserver, EventRegistration>,
  event: ScopedSeatEvent,
  options: { nextSeq(): number; readonly logger: Logger | undefined },
): void {
  // The original event is offered to every observer first; a new divergence notice is allocated and
  // sent only after that, so the shared connection never carries a diverged frame ahead of the
  // event that caused it.
  const pending: PendingDiverged[] = [];
  for (const [observer, target] of [...registrations]) {
    deliverToScopedObserver(observer, target, { event, logger: options.logger }, pending);
  }
  deliverDivergedNotices(pending, options);
}

export function wakeActivity(
  channel: EventChannel | undefined,
  seat: SeatName,
  { activity, logger }: { readonly activity: ScopedEventActivity; readonly logger: Logger | undefined },
): void {
  if (channel && !channel.hasExited) {
    fanOutEvent(channel, { kind: "activity", seat, activity }, { logger });
  }
}

export function viewerCountOf(channel: EventChannel | undefined): number {
  const observers = channel?.registrations.keys() ?? [];
  return [...observers].filter((observer: SeatObserver): boolean => observer.shouldReceiveOutput).length;
}
