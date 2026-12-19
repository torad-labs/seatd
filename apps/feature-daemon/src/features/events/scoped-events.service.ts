import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  EventSubscription,
  ScopedEventActivity,
  ScopedObserverCapReached,
  SeatExitNotice,
  SeatSpawnedNotice,
} from "./event.types.ts";
import { type EventRegistration, fanOutScopedEvent } from "./event-delivery.service.ts";
import type { ScopedSeatObserver } from "./seat-observer.port.ts";

interface ScopedSeatMeta {
  readonly group: string | undefined;
  readonly isPipe: boolean;
}

interface ScopedEventState {
  readonly maxObservers: number;
  readonly logger: Logger | undefined;
  readonly registrations: Map<ScopedSeatObserver, EventRegistration>;
  readonly lastActivity: Map<SeatName, ScopedEventActivity>;
  readonly seatMeta: Map<SeatName, ScopedSeatMeta>;
  nextSeq: number;
}

function nextSequence(state: ScopedEventState): number {
  state.nextSeq += 1;
  return state.nextSeq;
}

function publishSpawned(state: ScopedEventState, seat: SeatName, notice: SeatSpawnedNotice): void {
  state.lastActivity.set(seat, "working");
  state.seatMeta.set(seat, { group: notice.group, isPipe: notice.isPipe });
  if (state.registrations.size === 0) {
    return;
  }
  fanOutScopedEvent(
    state.registrations,
    {
      kind: "spawned",
      seat,
      seq: nextSequence(state),
      pid: notice.pid,
      group: notice.group,
      isPipe: notice.isPipe,
      activity: "working",
    },
    { nextSeq: () => nextSequence(state), logger: state.logger },
  );
}

function publishActivity(state: ScopedEventState, seat: SeatName, activity: ScopedEventActivity): void {
  if (state.lastActivity.get(seat) === activity) {
    return;
  }
  state.lastActivity.set(seat, activity);
  if (state.registrations.size === 0) {
    return;
  }
  fanOutScopedEvent(
    state.registrations,
    { kind: "activity", seat, seq: nextSequence(state), activity },
    { nextSeq: () => nextSequence(state), logger: state.logger },
  );
}

function publishOutput(state: ScopedEventState, seat: SeatName): void {
  if (state.registrations.size === 0) {
    return;
  }
  fanOutScopedEvent(
    state.registrations,
    { kind: "output", seat, seq: nextSequence(state), activity: state.lastActivity.get(seat) ?? "working" },
    { nextSeq: () => nextSequence(state), logger: state.logger },
  );
}

function publishExited(state: ScopedEventState, seat: SeatName, exit: SeatExitNotice): void {
  state.lastActivity.set(seat, "dead");
  const meta = state.seatMeta.get(seat);
  if (state.registrations.size === 0) {
    return;
  }
  fanOutScopedEvent(
    state.registrations,
    {
      kind: "exit",
      seat,
      seq: nextSequence(state),
      exit,
      group: meta?.group,
      isPipe: meta?.isPipe,
      activity: "dead",
    },
    { nextSeq: () => nextSequence(state), logger: state.logger },
  );
}

function registerObserver(
  state: ScopedEventState,
  observer: ScopedSeatObserver,
): Result<EventSubscription, ScopedObserverCapReached> {
  if (state.registrations.size >= state.maxObservers) {
    return err({ kind: "scopedObserverCapReached", limit: state.maxObservers });
  }
  state.registrations.set(observer, { isDiverged: false });
  return ok({
    unsubscribe: (): void => {
      state.registrations.delete(observer);
    },
  });
}

export interface ScopedEventHub {
  spawned(seat: SeatName, notice: SeatSpawnedNotice): void;
  activityChanged(seat: SeatName, activity: ScopedEventActivity): void;
  output(seat: SeatName): void;
  exited(seat: SeatName, exit: SeatExitNotice): void;
  forgetSeat(seat: SeatName): void;
  subscribe(observer: ScopedSeatObserver): Result<EventSubscription, ScopedObserverCapReached>;
  observerDrained(observer: ScopedSeatObserver): void;
  observerCount(): number;
}

export function createScopedEventHub(deps: {
  readonly maxObservers: number;
  readonly logger: Logger | undefined;
}): ScopedEventHub {
  const state: ScopedEventState = {
    maxObservers: deps.maxObservers,
    logger: deps.logger,
    registrations: new Map(),
    lastActivity: new Map(),
    seatMeta: new Map(),
    nextSeq: 0,
  };
  return {
    spawned: (seat: SeatName, notice: SeatSpawnedNotice): void => publishSpawned(state, seat, notice),
    activityChanged: (seat: SeatName, activity: ScopedEventActivity): void =>
      publishActivity(state, seat, activity),
    output: (seat: SeatName): void => publishOutput(state, seat),
    exited: (seat: SeatName, exit: SeatExitNotice): void => publishExited(state, seat, exit),
    forgetSeat: (seat: SeatName): void => {
      state.lastActivity.delete(seat);
      state.seatMeta.delete(seat);
    },
    subscribe: (observer: ScopedSeatObserver): Result<EventSubscription, ScopedObserverCapReached> =>
      registerObserver(state, observer),
    observerDrained: (observer: ScopedSeatObserver): void => {
      const target = state.registrations.get(observer);
      if (target !== undefined) {
        target.isDiverged = false;
      }
    },
    observerCount: (): number => state.registrations.size,
  };
}
