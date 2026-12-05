import { describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  isSeatEpisodeId,
  KILL_EPISODE_CAPABILITY,
  KILL_EPISODE_VERB,
} from "@seatd/protocol/verb-kill-episode";
import { activityOfRow, readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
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
  UNREPORTED_END_SUMMARY,
} from "./pipe-child-seats.policy.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Surfaces any `seatd` child seat spawned from inside a Desktop pipe seat (where `requester === "seat:<parent>"`)
 * as a native Claude Desktop background subagent pane (`task_started`, `task_progress`, `task_notification`,
 * `background_tasks_changed`), and wires Desktop's `stop_task` control request to `seatd`'s `killEpisode` verb,
 * acknowledging delivery separately from the roster update that ends the task.
 */

const POLL_INTERVAL_MS = 1500;

interface ChildSeatClient {
  listSeats(): Promise<readonly SeatRow[] | undefined>;
  killEpisode(episodeId: string): Promise<Result<void, string>>;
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
  readonly acknowledgedStops: Set<string>;
  readonly onError: ((line: string) => void) | undefined;
  uuid(): string;
  isStopped: boolean;
  isPolling: boolean;
}

/** A colon cannot occur in a seat name, including legacy names. Only episode keys authorize Stop. */
function childKeyOf(row: SeatRow): string {
  if (isSeatEpisodeId(row.id)) {
    return `episode:${row.id}`;
  }
  return row.seat;
}

function trackedChild(key: string, row: SeatRow): TrackedChildSeat {
  let episodeId: string | undefined;
  if (isSeatEpisodeId(row.id)) {
    episodeId = row.id;
  }
  return {
    key,
    episodeId,
    description: descriptionOfSeat(row),
    activity: activityOfRow(row),
    work: row.work,
  };
}

function reconcileLiveChildren(
  state: WatcherState,
  sessionId: string,
  childrenBySeat: ReadonlyMap<string, SeatRow>,
): boolean {
  let hasChangedList = false;
  for (const [key, row] of childrenBySeat) {
    if (!row.hasExited) {
      const existing = state.active.get(key);
      const next = trackedChild(key, row);
      if (existing === undefined) {
        state.active.set(key, next);
        state.stdout.insertLine(childTaskStartedLine(next, { sessionId, uuid: state.uuid() }));
        hasChangedList = true;
      } else if (
        existing.description !== next.description ||
        existing.activity !== next.activity ||
        existing.work !== next.work
      ) {
        state.active.set(key, next);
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
  for (const [seat, tracked] of [...state.active.entries()]) {
    const row = childrenBySeat.get(seat);
    if (row === undefined || row.hasExited) {
      state.active.delete(seat);
      const outcome = exitOutcomeOfSeat(row, state.acknowledgedStops.delete(seat));
      if (outcome === undefined) {
        const meta = { sessionId, uuid: state.uuid(), summary: UNREPORTED_END_SUMMARY };
        state.stdout.insertLine(childTaskProgressLine(tracked, meta));
      } else {
        state.stdout.insertLine(
          childTaskNotificationLine({ seat, ...outcome, sessionId, uuid: state.uuid() }),
        );
      }
      hasChangedList = true;
    }
  }
  return hasChangedList;
}

function reconcileRows(state: WatcherState, sessionId: string, rows: readonly SeatRow[]): void {
  const childrenBySeat = new Map<string, SeatRow>();
  for (const row of rows) {
    if (row.requester === state.parentRequester && row.seat !== state.parentSeat) {
      childrenBySeat.set(childKeyOf(row), row);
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
  const entry = state.active.get(stop.seat);
  if (state.isStopped || entry?.episodeId === undefined) {
    state.stdout.insertLine(
      stopTaskErrorLine(stop.requestId, "Child seat invocation could not be identified; nothing was stopped"),
    );
    return;
  }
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
    outcome = await client.killEpisode(entry.episodeId);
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
  if (state.active.has(stop.seat)) {
    state.acknowledgedStops.add(stop.seat);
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
    killEpisode: async (episodeId: string): Promise<Result<void, string>> => {
      if (!client.hasCapability(KILL_EPISODE_CAPABILITY)) {
        return errOf("the daemon does not support stopping an exact seat episode");
      }
      const killed = await client.call("killEpisode", {
        args: { episodeId },
        read: KILL_EPISODE_VERB.readResult,
      });
      if (!killed.ok) {
        return errOf(describeFailure(killed.error));
      }
      if (!killed.value.isKilled) {
        return errOf("the daemon did not confirm the stop request for this seat episode");
      }
      return ok(undefined);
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
    acknowledgedStops: new Set(),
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
