import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  EventSubscription,
  ScopedEventActivity,
  ScopedObserverCapReached,
  SeatExitNotice,
  SeatReplacedNotice,
  SeatSpawnedNotice,
} from "./event.types.ts";
import { type EventRegistration, fanOutScopedEvent } from "./event-delivery.service.ts";
import type { ScopedSeatObserver } from "./seat-observer.port.ts";

interface ScopedSeatMeta {
  readonly group: string | undefined;
  readonly requester: string | undefined;
  readonly pid: number | undefined;
  readonly isPipe: boolean;
}

interface ScopedEventState {
  /** Subscribers that take output events, and those that leave them out, each up to its own cap. */
  readonly maxOutputObservers: number;
  readonly maxOutputFreeObservers: number;
  outputObservers: number;
  readonly logger: Logger | undefined;
  readonly registrations: Map<ScopedSeatObserver, EventRegistration>;
  readonly lastActivity: Map<SeatName, ScopedEventActivity>;
  readonly seatMeta: Map<SeatName, ScopedSeatMeta>;
  nextSeq: number;
}

function generationStarted(state: ScopedEventState, seat: SeatName): void {
  state.lastActivity.delete(seat);
  state.seatMeta.delete(seat);
}

/** A pipe seat's child replaced under the same generation: the meta keeps the new pid for every later event. */
function processReplaced(state: ScopedEventState, seat: SeatName, notice: SeatReplacedNotice): void {
  const meta = state.seatMeta.get(seat);
  if (meta !== undefined) {
    state.seatMeta.set(seat, { ...meta, pid: notice.pid });
    return;
  }
  state.seatMeta.set(seat, { group: undefined, requester: undefined, pid: notice.pid, isPipe: true });
}

function nextSequence(state: ScopedEventState): number {
  state.nextSeq += 1;
  return state.nextSeq;
}

/** What every scoped event stamps from the spawn cache, so delivery makes no registry read for a live seat. */
function metaOf(
  state: ScopedEventState,
  seat: SeatName,
): {
  readonly group: string | undefined;
  readonly requester: string | undefined;
  readonly pid: number | undefined;
  readonly isPipe: boolean | undefined;
} {
  const meta = state.seatMeta.get(seat);
  return { group: meta?.group, requester: meta?.requester, pid: meta?.pid, isPipe: meta?.isPipe };
}

function publishSpawned(state: ScopedEventState, seat: SeatName, notice: SeatSpawnedNotice): void {
  state.lastActivity.set(seat, "working");
  state.seatMeta.set(seat, {
    group: notice.group,
    requester: notice.requester,
    pid: notice.pid,
    isPipe: notice.isPipe,
  });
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
      requester: notice.requester,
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
    { kind: "activity", seat, seq: nextSequence(state), activity, ...metaOf(state, seat) },
    { nextSeq: () => nextSequence(state), logger: state.logger },
  );
}

function publishOutput(state: ScopedEventState, seat: SeatName): void {
  // Output is most of what the stream carries: with no subscriber that takes it, nothing is built or numbered.
  if (state.outputObservers === 0) {
    return;
  }
  fanOutScopedEvent(
    state.registrations,
    {
      kind: "output",
      seat,
      seq: nextSequence(state),
      activity: state.lastActivity.get(seat) ?? "working",
      ...metaOf(state, seat),
    },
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
      requester: meta?.requester,
      pid: exit.pid ?? meta?.pid,
      isPipe: meta?.isPipe,
      activity: "dead",
    },
    { nextSeq: () => nextSequence(state), logger: state.logger },
  );
}

function takesOutput(observer: ScopedSeatObserver): boolean {
  return observer.kinds === undefined || observer.kinds.has("output");
}

function registerObserver(
  state: ScopedEventState,
  observer: ScopedSeatObserver,
): Result<EventSubscription, ScopedObserverCapReached> {
  const isOutputTaker = takesOutput(observer);
  const outputFree = state.registrations.size - state.outputObservers;
  if (isOutputTaker && state.outputObservers >= state.maxOutputObservers) {
    return err({ kind: "scopedObserverCapReached", limit: state.maxOutputObservers, isOutputTaker: true });
  }
  if (!isOutputTaker && outputFree >= state.maxOutputFreeObservers) {
    return err({
      kind: "scopedObserverCapReached",
      limit: state.maxOutputFreeObservers,
      isOutputTaker: false,
    });
  }
  state.registrations.set(observer, { isDiverged: false });
  if (isOutputTaker) {
    state.outputObservers += 1;
  }
  return ok({
    unsubscribe: (): void => {
      if (state.registrations.delete(observer) && isOutputTaker) {
        state.outputObservers -= 1;
      }
    },
  });
}

export interface ScopedEventHub {
  /** A spawn under this name launched its process, or an adoption kept one: the name begins a new generation. */
  started(seat: SeatName): void;
  replaced(seat: SeatName, notice: SeatReplacedNotice): void;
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
  readonly maxOutputObservers: number;
  readonly maxOutputFreeObservers: number;
  readonly logger: Logger | undefined;
}): ScopedEventHub {
  const state: ScopedEventState = {
    maxOutputObservers: deps.maxOutputObservers,
    maxOutputFreeObservers: deps.maxOutputFreeObservers,
    outputObservers: 0,
    logger: deps.logger,
    registrations: new Map(),
    lastActivity: new Map(),
    seatMeta: new Map(),
    nextSeq: 0,
  };
  return {
    started: (seat: SeatName): void => generationStarted(state, seat),
    replaced: (seat: SeatName, notice: SeatReplacedNotice): void => processReplaced(state, seat, notice),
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
