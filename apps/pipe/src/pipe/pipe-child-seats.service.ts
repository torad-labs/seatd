import { describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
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
  stopTaskErrorLine,
  type TrackedChildSeat,
} from "./pipe-child-seats.policy.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Surfaces any `seatd` child seat spawned from inside a Desktop pipe seat (where `requester === "seat:<parent>"`)
 * as a native Claude Desktop background subagent pane (`task_started`, `task_progress`, `task_notification`,
 * `background_tasks_changed`), and wires Desktop's `stop_task` control request to `seatd`'s `kill` verb,
 * checking the kill outcome before hiding the child seat from Desktop.
 */

const POLL_INTERVAL_MS = 1500;

interface ChildSeatClient {
  listSeats(): Promise<readonly SeatRow[] | undefined>;
  killSeat(seat: string): Promise<Result<void, string>>;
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
  for (const seat of state.stoppedByUser) {
    if (!childrenBySeat.has(seat)) {
      state.stoppedByUser.delete(seat);
    }
  }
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
        const meta = { sessionId, uuid: state.uuid(), summary: progressSummaryOfSeat(row) };
        state.stdout.insertLine(childTaskProgressLine(next, meta));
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

async function stopChildSeat(
  state: WatcherState,
  stop: { readonly requestId: string; readonly seat: string },
): Promise<void> {
  const client = state.source.client();
  if (client === undefined) {
    const reason = "seatd daemon is unavailable";
    state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${reason}`);
    state.stdout.insertLine(
      stopTaskErrorLine(stop.requestId, `Failed to stop child seat ${stop.seat}: ${reason}`),
    );
    return;
  }
  let outcome: Result<void, string>;
  try {
    outcome = await client.killSeat(stop.seat);
  } catch (error: unknown) {
    outcome = errOf(describeError(error));
  }
  if (!outcome.ok) {
    state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${outcome.error}`);
    state.stdout.insertLine(
      stopTaskErrorLine(stop.requestId, `Failed to stop child seat ${stop.seat}: ${outcome.error}`),
    );
    return;
  }
  state.stoppedByUser.add(stop.seat);
  const sessionId = state.stdout.sessionId();
  if (state.active.delete(stop.seat) && sessionId !== undefined) {
    const stopped = {
      seat: stop.seat,
      status: "stopped" as const,
      summary: "Stopped from Desktop",
      sessionId,
      uuid: state.uuid(),
    };
    state.stdout.insertLine(childTaskNotificationLine(stopped));
    state.stdout.insertLine(
      childBackgroundTasksLine([...state.active.values()], { sessionId, uuid: state.uuid() }),
    );
  }
  state.stdout.insertLine(stopTaskAckLine(stop.requestId));
}

function interceptStopSeat(state: WatcherState, line: string): boolean {
  const stop = parseStopSeatRequest(line);
  if (stop === undefined) {
    return false;
  }
  void stopChildSeat(state, stop).catch((error: unknown) => {
    state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${describeError(error)}`);
  });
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
    killSeat: async (seat: string): Promise<Result<void, string>> => {
      const killed = await client.call("kill", { args: { seat }, read: readKillResult });
      if (killed.ok) {
        return ok(undefined);
      }
      return errOf(describeFailure(killed.error));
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
  const timer = setInterval(() => {
    void pollChildren(state).catch((error: unknown) =>
      state.onError?.(`seatd-pipe: child-seat poll failed: ${describeError(error)}`),
    );
  }, options.pollMs ?? POLL_INTERVAL_MS);
  return {
    tryInterceptControl: (line: string): boolean => interceptStopSeat(state, line),
    pollOnce: (): Promise<void> => pollChildren(state),
    stop: (): void => {
      state.isStopped = true;
      clearInterval(timer);
    },
  };
}

export type { ChildSeatClient, ChildSeatSource, ChildSeatWatcher };
export { clientOfSeatd, createChildSeatWatcher };
