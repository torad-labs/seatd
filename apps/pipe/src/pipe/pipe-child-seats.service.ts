import type { SeatdClient } from "@seatd/client/seatd-client";
import { activityOfRow, readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import { readKillResult } from "@seatd/protocol/verb-results-seat-input";
import {
  childBackgroundTasksLine,
  childTaskNotificationLine,
  childTaskProgressLine,
  childTaskStartedLine,
  descriptionOfSeat,
  exitOutcomeOfSeat,
  parseStopSeatRequest,
  progressSummaryOfSeat,
  stopTaskAckLine,
  type TrackedChildSeat,
} from "./pipe-child-seats.policy.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { PipeChild, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import {
  createRegistrationStartSessionInterceptor,
  type StartSessionInterceptor,
} from "./pipe-start-session.service.ts";
import { createStdoutRelay, type StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Surfaces any `seatd` child seat spawned from inside a Desktop pipe seat (where `requester === "seat:<parent>"`)
 * as a native Claude Desktop background subagent pane (`task_started`, `task_progress`, `task_notification`,
 * `background_tasks_changed`), and wires Desktop's `stop_task` control request to `seatd`'s `kill` verb.
 */

const POLL_INTERVAL_MS = 1500;

interface ChildSeatClient {
  listSeats(): Promise<readonly SeatRow[] | undefined>;
  killSeat(seat: string): Promise<void>;
}

interface ChildSeatSource {
  readonly parentSeat: string;
  readonly isDone: boolean;
  client(): ChildSeatClient | undefined;
}

interface ChildSeatWatcher {
  tryInterceptControl(line: string): boolean;
  pollOnce(): Promise<void>;
  stop(): void;
}

interface DesktopOutputFacade {
  readonly childSeats: ChildSeatWatcher;
  bindInput(insert: (line: string) => Promise<Insertion>): void;
  readonly controllerHooks: {
    onChildStarted(child: PipeChild): void;
    onInterceptControl(line: string): boolean;
    readonly openTurn: OpenTurnWatch;
    readonly stdoutRelay: Pick<StdoutRelay, "sessionId" | "takeModeSaid">;
  };
}

interface WatcherState {
  readonly parentRequester: string;
  readonly parentSeat: string;
  readonly source: ChildSeatSource;
  readonly stdout: StdoutRelay;
  readonly active: Map<string, TrackedChildSeat>;
  readonly stoppedByUser: Set<string>;
  readonly onError: ((line: string) => void) | undefined;
  uuid(): string;
  isStopped: boolean;
  isPolling: boolean;
}

function reconcileLiveChildren(
  state: WatcherState,
  sessionId: string,
  childrenBySeat: ReadonlyMap<string, SeatRow>,
): boolean {
  let hasChangedList = false;
  for (const row of childrenBySeat.values()) {
    if (!(row.hasExited || state.stoppedByUser.has(row.seat))) {
      const existing = state.active.get(row.seat);
      const next: TrackedChildSeat = {
        seat: row.seat,
        description: descriptionOfSeat(row),
        activity: activityOfRow(row),
        work: row.work,
      };
      if (existing === undefined) {
        state.active.set(row.seat, next);
        state.stdout.insertLine(childTaskStartedLine(next, { sessionId, uuid: state.uuid() }));
        hasChangedList = true;
      } else if (existing.activity !== next.activity || existing.work !== next.work) {
        state.active.set(row.seat, next);
        state.stdout.insertLine(
          childTaskProgressLine(next, {
            sessionId,
            uuid: state.uuid(),
            summary: progressSummaryOfSeat(row),
          }),
        );
      }
    }
  }
  return hasChangedList;
}

function reconcileExitedChildren(
  state: WatcherState,
  sessionId: string,
  childrenBySeat: ReadonlyMap<string, SeatRow>,
): boolean {
  let hasChangedList = false;
  for (const [seat] of [...state.active.entries()]) {
    const row = childrenBySeat.get(seat);
    if (row === undefined || row.hasExited) {
      state.active.delete(seat);
      const outcome = exitOutcomeOfSeat(row);
      state.stdout.insertLine(childTaskNotificationLine({ seat, ...outcome, sessionId, uuid: state.uuid() }));
      hasChangedList = true;
    }
  }
  return hasChangedList;
}

function reconcileRows(state: WatcherState, sessionId: string, rows: readonly SeatRow[]): void {
  const childrenBySeat = new Map<string, SeatRow>();
  for (const row of rows) {
    if (row.requester === state.parentRequester && row.seat !== state.parentSeat) {
      childrenBySeat.set(row.seat, row);
    }
  }
  const liveChanged = reconcileLiveChildren(state, sessionId, childrenBySeat);
  const exitedChanged = reconcileExitedChildren(state, sessionId, childrenBySeat);
  if (liveChanged || exitedChanged) {
    state.stdout.insertLine(
      childBackgroundTasksLine([...state.active.values()], { sessionId, uuid: state.uuid() }),
    );
  }
}

async function pollChildren(state: WatcherState): Promise<void> {
  if (state.isStopped || state.isPolling || state.source.isDone) {
    return;
  }
  const sessionId = state.stdout.sessionId();
  const client = state.source.client();
  if (sessionId === undefined || client === undefined) {
    return;
  }
  state.isPolling = true;
  try {
    const seats = await client.listSeats();
    if (seats !== undefined && !state.isStopped) {
      reconcileRows(state, sessionId, seats);
    }
  } catch (error: unknown) {
    state.onError?.(`seatd-pipe: child-seat list failed: ${describeError(error)}`);
  } finally {
    state.isPolling = false;
  }
}

function interceptStopSeat(state: WatcherState, line: string): boolean {
  const stop = parseStopSeatRequest(line);
  if (stop === undefined) {
    return false;
  }
  state.stoppedByUser.add(stop.seat);
  const client = state.source.client();
  if (client !== undefined) {
    void client.killSeat(stop.seat).catch((error: unknown) => {
      state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${describeError(error)}`);
    });
  }
  const sessionId = state.stdout.sessionId();
  if (state.active.delete(stop.seat) && sessionId !== undefined) {
    const notification = childTaskNotificationLine({
      seat: stop.seat,
      status: "stopped",
      summary: "Stopped from Desktop",
      sessionId,
      uuid: state.uuid(),
    });
    state.stdout.insertLine(notification);
    state.stdout.insertLine(
      childBackgroundTasksLine([...state.active.values()], { sessionId, uuid: state.uuid() }),
    );
  }
  state.stdout.insertLine(stopTaskAckLine(stop.requestId));
  return true;
}

function clientOfSeatd(client: SeatdClient): ChildSeatClient {
  return {
    listSeats: async (): Promise<readonly SeatRow[] | undefined> => {
      const listed = await client.call("list", { read: readListResult });
      if (listed.ok) {
        return listed.value.seats;
      }
      return undefined;
    },
    killSeat: async (seat: string): Promise<void> => {
      await client.call("kill", { args: { seat }, read: readKillResult });
    },
  };
}

/** Watches `seatd` for child seats spawned by `source.parentSeat` and projects them into Desktop task panes. */
function createChildSeatWatcher(options: {
  readonly source: ChildSeatSource;
  readonly stdout: StdoutRelay;
  readonly pollMs?: number;
  onError?(line: string): void;
  uuid?(): string;
}): ChildSeatWatcher {
  const state: WatcherState = {
    parentRequester: `seat:${options.source.parentSeat}`,
    parentSeat: options.source.parentSeat,
    source: options.source,
    stdout: options.stdout,
    active: new Map(),
    stoppedByUser: new Set(),
    onError: options.onError,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    isStopped: false,
    isPolling: false,
  };
  const pollMs = options.pollMs ?? POLL_INTERVAL_MS;
  const timer = setInterval(() => {
    void pollChildren(state);
  }, pollMs);
  return {
    tryInterceptControl: (line: string): boolean => interceptStopSeat(state, line),
    pollOnce: (): Promise<void> => pollChildren(state),
    stop: (): void => {
      state.isStopped = true;
      clearInterval(timer);
    },
  };
}

/** Builds the stdout relay, child-seat watcher, and start_session model enforcer for a Desktop pipe seat. */
function createDesktopOutputFacade(
  deps: Pick<PipeRunDeps, "desktop" | "err">,
  registration: Registration,
  firstChild: PipeChild,
): DesktopOutputFacade | undefined {
  const { desktop } = deps;
  if (registration.hostSession === undefined || desktop === undefined) {
    return undefined;
  }
  let interceptor: StartSessionInterceptor | undefined;
  let openTurn: OpenTurnWatch | undefined;
  const stdout = createStdoutRelay(desktop.write, {
    onLine: (line: string): void => {
      openTurn?.onChildLine(line);
      interceptor?.onChildLine(line);
    },
    onError: deps.err,
  });
  openTurn = createOpenTurnWatch(stdout, { frames: desktop.frames });
  interceptor = createRegistrationStartSessionInterceptor(registration, {
    bridge: desktop.startSession,
    writeToDesktop: (line: string): void => stdout.insertLine(line),
  });
  openTurn.attach(firstChild);
  const source: ChildSeatSource = {
    parentSeat: registration.plan.seat,
    get isDone(): boolean {
      return registration.isDone;
    },
    client: (): ChildSeatClient | undefined => {
      const { client } = registration;
      if (client === undefined || client.failure !== undefined) {
        return undefined;
      }
      return clientOfSeatd(client);
    },
  };
  const baseChildSeats = createChildSeatWatcher({ source, stdout, onError: deps.err });
  return {
    childSeats: {
      tryInterceptControl: (line: string): boolean => baseChildSeats.tryInterceptControl(line),
      pollOnce: (): Promise<void> => baseChildSeats.pollOnce(),
      stop: (): void => {
        interceptor.stop();
        baseChildSeats.stop();
      },
    },
    bindInput: (insert: (line: string) => Promise<Insertion>): void => interceptor.bindInsert(insert),
    controllerHooks: {
      onChildStarted: openTurn.attach,
      onInterceptControl: (line: string): boolean =>
        baseChildSeats.tryInterceptControl(line) || interceptor.tryInterceptStdin(line),
      openTurn,
      stdoutRelay: stdout,
    },
  };
}

export type { ChildSeatClient, ChildSeatSource, ChildSeatWatcher, DesktopOutputFacade };
export { createChildSeatWatcher, createDesktopOutputFacade };
