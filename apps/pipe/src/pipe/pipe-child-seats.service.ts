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
import { interceptStopSeat, refuseHeldStops, sendHeldStops } from "./pipe-child-seats-stop.service.ts";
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
 *
 * The roster is read every one and a half seconds, as it always was, unless the daemon tells the launcher's held ask
 * of each change to a seat the program started (`pipe-child-seats-changed`). Then it is read on that news, once when
 * the news begins (on every new connection), and on a thirty-second safety pass while no task is running. The news is
 * heard only while an ask is out: while the launcher puts a line in between two asks the old clock reads, and the
 * next ask reads once. While a task runs the old clock stays, since the daemon reads a seat's activity afresh only
 * when it is asked, so a change of what a task is doing is noticed as soon as before. A read that fails or cannot run
 * keeps the old clock until one succeeds.
 */

const POLL_INTERVAL_MS = 1500;
const SAFETY_PASS_MS = 30_000;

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

/** Reads the roster; asked while a read runs, it reads once more after it, so no news is left unread. */
async function pollChildren(state: WatcherState): Promise<void> {
  if (state.isPolling) {
    state.hasPendingPoll = true;
    return;
  }
  if (state.isStopped || state.source.isDone) {
    refuseHeldStops(state);
    return;
  }
  const sessionId = state.stdout.sessionId();
  const client = state.source.client();
  // Only a clean read catches up; one that fails or cannot run leaves the old clock on.
  state.isCaughtUp = false;
  if (sessionId === undefined || client === undefined) {
    return;
  }
  state.isPolling = true;
  state.hasPendingPoll = false;
  try {
    const seats = await client.listSeats();
    if (seats !== undefined && !state.isStopped) {
      reconcileRows(state, sessionId, seats);
      sendHeldStops(state, client);
      state.isCaughtUp = !state.hasPendingPoll;
    }
  } catch (error: unknown) {
    state.onError?.(`seatd-pipe: child-seat list failed: ${describeError(error)}`);
  } finally {
    state.isPolling = false;
  }
  if (state.hasPendingPoll) {
    await pollChildren(state);
  }
}

/** How long until the next read: the safety pass only while the news holds, is read up, and no task runs. */
function nextReadMs(
  state: WatcherState,
  timing: { readonly pollMs: number; readonly safetyPassMs: number },
): number {
  if (state.isHearingNews && state.isCaughtUp && state.active.size === 0) {
    return timing.safetyPassMs;
  }
  return timing.pollMs;
}

/** The watcher's reads: on its clock, which each read sets again, and at once on news. */
function readsOf(
  state: WatcherState,
  timing: { readonly pollMs: number; readonly safetyPassMs: number },
): { readNow(): void; reschedule(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reschedule = (): void => {
    clearTimeout(timer);
    if (!state.isStopped) {
      timer = setTimeout(readNow, nextReadMs(state, timing));
    }
  };
  function readNow(): void {
    void pollChildren(state)
      .finally(reschedule)
      .catch((error: unknown) =>
        state.onError?.(`seatd-pipe: child-seat poll failed: ${describeError(error)}`),
      );
  }
  return { readNow, reschedule, stop: (): void => clearTimeout(timer) };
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
  readonly safetyPassMs?: number;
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
    heldStops: [],
    endedByAnswer: new Set(),
    onError: options.onError,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    isStopped: false,
    isPolling: false,
    hasPendingPoll: false,
    isHearingNews: false,
    isCaughtUp: false,
  };
  const reads = readsOf(state, {
    pollMs: options.pollMs ?? POLL_INTERVAL_MS,
    safetyPassMs: options.safetyPassMs ?? SAFETY_PASS_MS,
  });
  reads.reschedule();
  return {
    tryInterceptControl: (line: string): boolean => interceptStopSeat(state, line),
    pollOnce: (): Promise<void> => pollChildren(state),
    hearsNews: (isHearing: boolean): void => {
      if (isHearing === state.isHearingNews) {
        return;
      }
      state.isHearingNews = isHearing;
      state.isCaughtUp = false;
      if (isHearing) {
        reads.readNow();
      } else {
        reads.reschedule();
      }
    },
    onNews: (): void => {
      state.isCaughtUp = false;
      reads.readNow();
    },
    stop: (): void => {
      state.isStopped = true;
      reads.stop();
      refuseHeldStops(state);
    },
  };
}

export type { ChildSeatClient, ChildSeatSource, ChildSeatWatcher } from "./pipe-child-seats.types.ts";
export { clientOfSeatd, createChildSeatWatcher };
