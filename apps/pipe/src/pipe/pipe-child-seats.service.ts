import { describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import { isSeatEpisodeId } from "@seatd/protocol/seat-episode-id";
import {
  KILL_EPISODE_CAPABILITY,
  KILL_EPISODE_VERB,
  type ObservedExit,
} from "@seatd/protocol/verb-kill-episode";
import { activityOfRow, readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import {
  childBackgroundTasksLine,
  childTaskProgressLine,
  childTaskStartedLine,
  descriptionOfSeat,
  type ExitOutcome,
  exitOutcomeOfSeat,
  progressSummaryOfSeat,
  type TrackedChildSeat,
} from "./pipe-child-seats.policy.ts";
import type {
  ChildSeatClient,
  ChildSeatSource,
  ChildSeatWatcher,
  WatcherState,
} from "./pipe-child-seats.types.ts";
import { endTask } from "./pipe-child-seats-end.service.ts";
import { interceptStopSeat } from "./pipe-child-seats-stop.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Surfaces any `seatd` child seat spawned from inside a Desktop pipe seat (where `requester === "seat:<parent>"`)
 * as a native Claude Desktop background subagent pane (`task_started`, `task_progress`, `task_notification`,
 * `background_tasks_changed`), and wires Desktop's `stop_task` control request to `seatd`'s `killEpisode` verb.
 *
 * A task ends on one thing only: an exit someone observed, told either by the roster or by the daemon's answer to the
 * Stop, which may be the only place an exit is told when the seat is reaped the moment it ends. A delivered Stop is
 * acknowledged to Desktop and ends nothing by itself. Each task ends once, whichever source tells of its exit first.
 */

const POLL_INTERVAL_MS = 1500;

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
    if (!(row.hasExited || state.endedByAnswer.has(key))) {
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

/** A Stop's answer is still coming and may say how the seat ended, which a row that is gone or bare cannot. */
function isAwaitingStopAnswer(state: WatcherState, key: string, outcome: ExitOutcome | undefined): boolean {
  return outcome === undefined && (state.stopsInFlight.get(key) ?? 0) > 0;
}

function reconcileExitedChildren(
  state: WatcherState,
  sessionId: string,
  childrenBySeat: ReadonlyMap<string, SeatRow>,
): boolean {
  let hasChangedList = false;
  for (const [key, tracked] of [...state.active.entries()]) {
    const row = childrenBySeat.get(key);
    const outcome = exitOutcomeOfSeat(row);
    if ((row === undefined || row.hasExited) && !isAwaitingStopAnswer(state, key, outcome)) {
      endTask(state, { sessionId, key, tracked, outcome });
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
  for (const key of [...state.endedByAnswer]) {
    if (childrenBySeat.get(key)?.hasExited !== false) {
      state.endedByAnswer.delete(key);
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

function clientOfSeatd(client: SeatdClient): ChildSeatClient {
  return {
    listSeats: async (): Promise<readonly SeatRow[] | undefined> => {
      const listed = await client.call("list", { read: readListResult });
      if (listed.ok) {
        return listed.value.seats;
      }
      return undefined;
    },
    killEpisode: async (episodeId: string): Promise<Result<ObservedExit | undefined, string>> => {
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
      return ok(killed.value.observedExit);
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
    stopsInFlight: new Map(),
    endedByAnswer: new Set(),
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

export type { ChildSeatClient, ChildSeatSource, ChildSeatWatcher } from "./pipe-child-seats.types.ts";
export { clientOfSeatd, createChildSeatWatcher };
