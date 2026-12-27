import type { ActivityState } from "#kernel/activity-record.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ActivityAssessmentOptions,
  EventSubscription,
  ScopedEventActivity,
  ScopedObserverCapReached,
  SeatExitNotice,
  SeatReplacedNotice,
  SeatSpawnedNotice,
} from "./event.types.ts";
import {
  assessedAmong,
  type EventRegistration,
  fanOutScopedEvent,
  wantingKind,
} from "./event-delivery.service.ts";
import type { ScopedSeatObserver } from "./seat-observer.port.ts";

interface ScopedSeatMeta {
  readonly group: string | undefined;
  readonly requester: string | null | undefined;
  readonly pid: number | undefined;
  readonly isPipe: boolean;
}

interface ScopedEventState {
  readonly wake?: ((seat: SeatName) => void) | undefined;
  /** Subscribers that take output events, and those that leave them out, each up to its own cap. */
  readonly maxOutputObservers: number;
  readonly maxOutputFreeObservers: number;
  outputObservers: number;
  /** Subscribers that name the kinds they want; with none, every subscriber wants every kind. */
  narrowingObservers: number;
  /** Subscribers that asked for the assessed state; with none, a change of it alone is never built. */
  assessedObservers: number;
  readonly logger: Logger | undefined;
  readonly registrations: Map<ScopedSeatObserver, EventRegistration>;
  readonly lastActivity: Map<SeatName, ScopedEventActivity>;
  /** What each seat was last assessed to be doing; a seat with none here has not been assessed since it started. */
  readonly lastAssessed: Map<SeatName, ActivityState>;
  readonly seatMeta: Map<SeatName, ScopedSeatMeta>;
  nextSeq: number;
}

function generationStarted(state: ScopedEventState, seat: SeatName): void {
  state.lastActivity.delete(seat);
  state.lastAssessed.delete(seat);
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
  readonly requester: string | null | undefined;
  readonly pid: number | undefined;
  readonly isPipe: boolean | undefined;
} {
  const meta = state.seatMeta.get(seat);
  return { group: meta?.group, requester: meta?.requester, pid: meta?.pid, isPipe: meta?.isPipe };
}

function publishSpawned(state: ScopedEventState, seat: SeatName, notice: SeatSpawnedNotice): void {
  state.lastActivity.set(seat, "working");
  state.lastAssessed.delete(seat);
  state.seatMeta.set(seat, {
    group: notice.group,
    requester: notice.requester,
    pid: notice.pid,
    isPipe: notice.isPipe,
  });
  const targets = wantingKind(state, "spawned");
  if (targets.size === 0) {
    return;
  }
  fanOutScopedEvent(
    targets,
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

/**
 * A reading of a seat's activity: the word every subscriber hears, and what the reading assessed. A change of the word
 * goes to every subscriber that wants activity. A change of the assessed state while the word stays, as when a seat
 * assessed unknown, which reads `working`, is found to be working, goes only to those that asked for it, and is
 * neither built nor numbered when none did. A seat not assessed since it started is unknown.
 */
function publishActivity(
  state: ScopedEventState,
  seat: SeatName,
  reading: { readonly activity: ScopedEventActivity; readonly assessed: ActivityState },
): void {
  const { activity, assessed } = reading;
  const isWordKept = state.lastActivity.get(seat) === activity;
  if (isWordKept && (state.lastAssessed.get(seat) ?? "unknown") === assessed) {
    return;
  }
  state.lastActivity.set(seat, activity);
  state.lastAssessed.set(seat, assessed);
  state.wake?.(seat);
  if (isWordKept && state.assessedObservers === 0) {
    return;
  }
  let targets = wantingKind(state, "activity");
  if (isWordKept) {
    targets = assessedAmong(targets);
  }
  if (targets.size === 0) {
    return;
  }
  fanOutScopedEvent(
    targets,
    { kind: "activity", seat, seq: nextSequence(state), activity, assessed, ...metaOf(state, seat) },
    { nextSeq: () => nextSequence(state), logger: state.logger },
  );
}

function publishOutput(state: ScopedEventState, seat: SeatName): void {
  // Output is most of what the stream carries: with no subscriber that takes it, nothing is built or numbered.
  if (state.outputObservers === 0) {
    return;
  }
  fanOutScopedEvent(
    wantingKind(state, "output"),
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
  state.lastAssessed.set(seat, "dead");
  const targets = wantingKind(state, "exit");
  if (targets.size === 0) {
    return;
  }
  const meta = state.seatMeta.get(seat);
  fanOutScopedEvent(
    targets,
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
  const isNarrowing = observer.kinds !== undefined;
  const isAssessedTaker = observer.takesAssessed === true;
  // The counts follow the registrations: an observer registered again is still one, and is removed once.
  const unsubscribe = (): void => {
    if (state.registrations.delete(observer)) {
      state.outputObservers -= Number(isOutputTaker);
      state.narrowingObservers -= Number(isNarrowing);
      state.assessedObservers -= Number(isAssessedTaker);
    }
  };
  if (state.registrations.has(observer)) {
    return ok({ unsubscribe });
  }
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
  state.outputObservers += Number(isOutputTaker);
  state.narrowingObservers += Number(isNarrowing);
  state.assessedObservers += Number(isAssessedTaker);
  return ok({ unsubscribe });
}

export interface ScopedEventHub {
  /** A spawn under this name launched its process, or an adoption kept one: the name begins a new generation. */
  started(seat: SeatName): void;
  replaced(seat: SeatName, notice: SeatReplacedNotice): void;
  spawned(seat: SeatName, notice: SeatSpawnedNotice): void;
  /** A reading of the seat's activity; `assessed` is what it assessed, and the word itself when not given. */
  activityChanged(seat: SeatName, activity: ScopedEventActivity, reading?: ActivityAssessmentOptions): void;
  output(seat: SeatName): void;
  exited(seat: SeatName, exit: SeatExitNotice): void;
  forgetSeat(seat: SeatName): void;
  subscribe(observer: ScopedSeatObserver): Result<EventSubscription, ScopedObserverCapReached>;
  observerDrained(observer: ScopedSeatObserver): void;
  observerCount(): number;
}

export function createScopedEventHub(deps: {
  wake?(seat: SeatName): void;
  readonly maxOutputObservers: number;
  readonly maxOutputFreeObservers: number;
  readonly logger: Logger | undefined;
}): ScopedEventHub {
  const state: ScopedEventState = {
    wake: deps.wake,
    maxOutputObservers: deps.maxOutputObservers,
    maxOutputFreeObservers: deps.maxOutputFreeObservers,
    outputObservers: 0,
    narrowingObservers: 0,
    assessedObservers: 0,
    logger: deps.logger,
    registrations: new Map(),
    lastActivity: new Map(),
    lastAssessed: new Map(),
    seatMeta: new Map(),
    nextSeq: 0,
  };
  return {
    started: (seat: SeatName): void => generationStarted(state, seat),
    replaced: (seat: SeatName, notice: SeatReplacedNotice): void => processReplaced(state, seat, notice),
    spawned: (seat: SeatName, notice: SeatSpawnedNotice): void => publishSpawned(state, seat, notice),
    activityChanged: (
      seat: SeatName,
      activity: ScopedEventActivity,
      reading?: ActivityAssessmentOptions,
    ): void => publishActivity(state, seat, { activity, assessed: reading?.assessed ?? activity }),
    output: (seat: SeatName): void => publishOutput(state, seat),
    exited: (seat: SeatName, exit: SeatExitNotice): void => publishExited(state, seat, exit),
    forgetSeat: (seat: SeatName): void => {
      state.lastActivity.delete(seat);
      state.lastAssessed.delete(seat);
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
