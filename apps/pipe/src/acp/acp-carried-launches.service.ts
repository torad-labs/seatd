import { carriedLabelOf, GONE_SUMMARY } from "./acp-carried-launches.policy.ts";
import {
  backgroundTasksChangedFrame,
  taskNotificationFrame,
  taskProgressFrame,
  taskStartedFrame,
} from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import type { FrameContext } from "./acp-frames.policy.ts";
import type { TaskEnding } from "./acp-interaction-work.types.ts";
import type { CarriedFound, CarriedLaunches, CarriedRow } from "./acp-session-deps.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { ActiveTaskSummary } from "./acp-task.types.ts";

/*
 * The rows of commands that outlived the `agy` connection they were started on (`acp-carried-launches.policy.ts`):
 * its `agy` was lost, the conversation was cleared, or the launcher was closed and the session resumed. The change of
 * connection tells Desktop nothing of such a row and signals nothing. When the next `agy` is open the row is shown
 * again under the id it had, as what the operating system says of its command now:
 *
 * - still running, as the very process its launch record names: the row is listed, and its Stop is made on that
 *   process's group alone, through the folder the launch was recorded in;
 * - verified to have exited: the row says once that it is no longer running and that its outcome was not reported,
 *   and is listed no longer. It is told no terminal status: nobody is left to say how the command ended. Only an
 *   exit seen after a Stop made in this session ends the row as stopped. A result the connection that recorded the
 *   row had already accepted is kept with its record (`CarriedRowRecord.stop`), and is told: `agy` answered the call
 *   as failed once an earlier Stop's signal had reached it, and the row ends as failed. A row whose earlier Stop's
 *   signal reached the command with no result accepted says instead that its outcome is not available here. Neither
 *   is said to have stopped: that is never inferred from an earlier Stop alone;
 * - anything else: the row is listed and says its state is unknown, and its Stop is refused with the reason and
 *   signals nothing.
 *
 * A carried row is known by its row id alone. It is never found by a call's id or a task's name, so a call or task
 * of the new connection that bears the same one is another row with another command, and neither's Stop or end
 * reaches the other.
 */

/** What this session has done with a carried row. */
interface CarriedView {
  /** The connection the row was last shown on; none when it was shown with no `agy` open, or not at all. */
  shownOn: string | undefined;
  isShown: boolean;
  isWatched: boolean;
  /** A Stop signalled the command and its end is still to be seen. */
  isSignalled: boolean;
  /** A Stop of the row is being made: the row's end is the Stop's to tell, and the watch only notes what it saw. */
  isStopping: boolean;
  /** The command was seen gone by a Stop, or by the watch while a Stop was being made: its end is the Stop's to tell. */
  isSeenGone: boolean;
  isEnded: boolean;
}

const views = new WeakMap<AcpSessionState, Map<string, CarriedView>>();

function viewOf(state: AcpSessionState, rowId: string): CarriedView {
  const held = views.get(state) ?? new Map<string, CarriedView>();
  views.set(state, held);
  let view = held.get(rowId);
  if (view === undefined) {
    view = {
      shownOn: undefined,
      isShown: false,
      isWatched: false,
      isSignalled: false,
      isStopping: false,
      isSeenGone: false,
      isEnded: false,
    };
    held.set(rowId, view);
  }
  return view;
}

function contextOf(state: AcpSessionState): FrameContext {
  return {
    sessionId: state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId,
    uuid: () => state.deps.uuid(),
  };
}

function descriptionOf(row: CarriedRow): string {
  return row.description ?? carriedLabelOf(row.rowId);
}

/**
 * Lists the running rows again, the carried ones among them, on the open drawer or with none open. With no `agy`
 * open the list is still the whole of what runs: the schedules the session runs itself, and every carried row not
 * yet ended, drawn on a connection or not. Desktop replaces its list with each one it is given, so a list short of a
 * row would tell it the row had ended.
 */
function relist(state: AcpSessionState, port: CarriedLaunches): void {
  if (state.live !== undefined) {
    state.live.drawer.relistBackgroundTasks();
    return;
  }
  const schedules: ActiveTaskSummary[] = (state.ownedSchedules?.active() ?? []).map((task) => ({
    taskId: task.id,
    taskType: "local_bash",
    description: task.description ?? "Scheduled wakeup",
  }));
  state.deps.writeLine(backgroundTasksChangedFrame(contextOf(state), [...schedules, ...port.listed()]));
}

/** The one end of a carried command a Stop of this session ended. */
const STOPPED_SUMMARY = "Stopped";
/** Said when an earlier Stop signalled it and no result was accepted: that Stop alone does not say it stopped. */
const UNAVAILABLE_SUMMARY =
  "No longer running; an earlier Stop signalled it, and its outcome is not available on this connection.";
/** The end of one `agy` answered as failed after an earlier connection's Stop signalled it. */
const FAILED_AFTER_STOP_SUMMARY = "agy reported it failed after an earlier Stop signalled it.";

/**
 * How a carried row ends: `stopped` after a Stop made in this session whose command was then seen gone; `gone` for a
 * command verified to have exited that nobody stopped here, which is told as its record keeps what an earlier Stop did
 * (`endOfGone`).
 */
type CarriedEnd = "stopped" | "gone";

/**
 * How a row whose command was seen gone, and that no Stop of this session ended, is told its end: as failed when the
 * connection that recorded it had accepted `agy`'s answer that its call failed after that connection's Stop had
 * signalled it; as a command whose outcome is not available here when that Stop's signal reached it and no result was
 * accepted; and otherwise as one whose outcome was not reported.
 */
function endOfGone(row: CarriedRow): "failed" | "unavailable" | "unreported" {
  if (row.stop === "failed") {
    return "failed";
  }
  if (row.stop === "signalled") {
    return "unavailable";
  }
  return "unreported";
}

function endTold(state: AcpSessionState, row: CarriedRow, end: Omit<TaskEnding, "task">): void {
  state.interaction.endTask({ task: row.rowId, ...end });
}

/**
 * Forgets the row and tells it its one end; true when it did. Whether the row may be forgotten is asked first, of
 * the evidence (`CarriedLaunches.forget`): a row that may not be is told nothing and stays listed, so that no row is
 * taken off Desktop's list on an end its own record does not bear out. A row stopped here ends as stopped. A row
 * whose command is merely gone is told no terminal status, which would be a claim of how it ended: it says that it is
 * no longer running, and the list of running rows that follows is without it.
 */
function endRow(
  state: AcpSessionState,
  port: CarriedLaunches,
  ended: { readonly row: CarriedRow; readonly how: CarriedEnd },
): boolean {
  const { row } = ended;
  const view = viewOf(state, row.rowId);
  if (view.isEnded || state.isClosed) {
    return false;
  }
  if (!port.forget(row.rowId)) {
    state.deps.log(
      `seatd-pipe: a carried row's end was not told: its record does not bear it out (task=${row.rowId})`,
    );
    return false;
  }
  view.isEnded = true;
  const named = { taskId: row.rowId, toolUseId: row.toolUseId, taskType: row.taskType, isBackgrounded: true };
  let told: ReturnType<typeof endOfGone> | "stopped" = "stopped";
  // A failure accepted before the handoff is how it ended, whichever Stop is credited with the signal it followed.
  if (ended.how === "gone" || row.stop === "failed") {
    told = endOfGone(row);
  }
  if (told === "stopped") {
    endTold(state, row, { outcome: "stopped", summary: STOPPED_SUMMARY });
    state.deps.writeLine(
      taskNotificationFrame(contextOf(state), { ...named, status: "stopped", summary: STOPPED_SUMMARY }),
    );
  } else if (told === "failed") {
    endTold(state, row, { outcome: "failed", summary: FAILED_AFTER_STOP_SUMMARY });
    state.deps.writeLine(
      taskNotificationFrame(contextOf(state), {
        ...named,
        status: "failed",
        summary: FAILED_AFTER_STOP_SUMMARY,
      }),
    );
  } else {
    let summary = GONE_SUMMARY;
    if (told === "unavailable") {
      summary = UNAVAILABLE_SUMMARY;
    }
    endTold(state, row, { outcome: "unreported", summary });
    state.deps.writeLine(
      taskProgressFrame(contextOf(state), { ...named, description: descriptionOf(row), summary }),
    );
  }
  relist(state, port);
  return true;
}

/** Whether a row not ended just now is still one Desktop is shown: the session is open, and nothing ended the row. */
function isShownStill(state: AcpSessionState, view: CarriedView): boolean {
  return !(view.isEnded || state.isClosed);
}

/** How the row of a command seen gone ends: as stopped only when a Stop of this session signalled it. */
function seenGoneEndOf(view: CarriedView): CarriedEnd {
  if (view.isSignalled) {
    return "stopped";
  }
  return "gone";
}

/**
 * Watches the row's command, signalling nothing, and ends the row when the command is seen gone. The watch is begun
 * by `begin`: on the reading that found the command running. A row whose record does not let it be ended then
 * (`endRow`) stays listed and says that its state is not known: that its command is gone proves nothing of whose
 * the record is, so the row is not left saying that it runs either.
 */
function watchRow(
  state: AcpSessionState,
  port: CarriedLaunches,
  watched: { readonly row: CarriedRow; begin(): Promise<boolean> | undefined },
): void {
  const { row } = watched;
  const view = viewOf(state, row.rowId);
  if (view.isWatched) {
    return;
  }
  const ended = watched.begin();
  if (ended === undefined) {
    return;
  }
  view.isWatched = true;
  ended
    .then((isGone: boolean): void => {
      view.isWatched = false;
      if (isGone && (view.isStopping || view.isSeenGone)) {
        // A Stop being made watches the same command, or one made has seen it gone and answered: what it answers
        // decides the words of the row's end, and the watch adds none.
        view.isSeenGone = true;
      } else if (
        isGone &&
        !endRow(state, port, { row, how: seenGoneEndOf(view) }) &&
        isShownStill(state, view)
      ) {
        sayUnresolved(state, row, UNENDED_WORDS);
      }
    })
    .catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: a carried command's end could not be watched (${describeError(error)})`);
    });
}

function sayUnresolved(state: AcpSessionState, row: CarriedRow, words: string): void {
  state.deps.writeLine(
    taskProgressFrame(contextOf(state), {
      taskId: row.rowId,
      toolUseId: row.toolUseId,
      taskType: row.taskType,
      description: descriptionOf(row),
      isBackgrounded: true,
      summary: words,
    }),
  );
}

/** What is said of a command found gone whose row's record does not let the row be ended. */
const UNENDED_WORDS = "State unknown: it could not be verified whether this command still runs.";

/** Shows the row under the id it had, as what was found of its command. */
function draw(
  state: AcpSessionState,
  port: CarriedLaunches,
  shown: { readonly row: CarriedRow; readonly found: CarriedFound },
): void {
  const { row } = shown;
  const found = shown.found.state;
  if (found === undefined) {
    return;
  }
  const view = viewOf(state, row.rowId);
  view.isShown = true;
  state.deps.writeLine(
    taskStartedFrame(contextOf(state), {
      taskId: row.rowId,
      toolUseId: row.toolUseId,
      taskType: row.taskType,
      description: descriptionOf(row),
      subagentType: undefined,
      isBackgrounded: true,
    }),
  );
  if (found.kind === "gone" && endRow(state, port, { row, how: "gone" })) {
    return;
  }
  port.list({ taskId: row.rowId, taskType: row.taskType, description: descriptionOf(row) });
  if (found.kind === "gone") {
    sayUnresolved(state, row, UNENDED_WORDS);
  } else if (found.kind === "unresolved") {
    sayUnresolved(state, row, found.words);
  } else {
    watchRow(state, port, { row, begin: () => shown.found.watch() });
  }
}

/** Whether the row is still to be shown on the connection `generation`: not ended, and not shown there already. */
function isDueOn(state: AcpSessionState, rowId: string, generation: string | undefined): boolean {
  const view = viewOf(state, rowId);
  return !(view.isEnded || (view.isShown && view.shownOn === generation));
}

/**
 * Shows, on the connection just opened, every row a command of an earlier connection still has. A row is shown once
 * for each connection, so opening again changes nothing; what was found of its command is read anew each time.
 *
 * The rows are read and shown a bounded batch at a time (`CarriedLaunches.statesOf`), and the session serves whatever
 * else waits between two batches: a control is not kept waiting on however many rows there are. What was found of a
 * batch is of the moment before its wait, so before anything of it is drawn or listed the session is asked again
 * whether it is still open on this connection, and each row whether it has ended or been let go meanwhile. The rows
 * an earlier translator left are waited for first (`settled`): none is shown before every folder was looked at.
 */
async function showCarriedRows(state: AcpSessionState): Promise<void> {
  const port = state.deps.carriedLaunches;
  const generation = state.live?.connection.generation;
  if (port === undefined) {
    return;
  }
  await port.settled();
  const isStale = (): boolean => state.isClosed || state.live?.connection.generation !== generation;
  if (isStale()) {
    return;
  }
  const due = port.rows().filter((row) => isDueOn(state, row.rowId, generation));
  let hasShown = false;
  for await (const batch of port.statesOf(due.map((row) => row.rowId))) {
    // Meanwhile the session may have closed, another connection may have opened, which is shown its rows by a call
    // of its own, and a row may have ended by its own watch or Stop.
    if (isStale()) {
      return;
    }
    const held = new Map(port.rows().map((row) => [row.rowId, row]));
    for (const found of batch) {
      const row = held.get(found.rowId);
      if (row !== undefined && found.state !== undefined && isDueOn(state, row.rowId, generation)) {
        viewOf(state, row.rowId).shownOn = generation;
        draw(state, port, { row, found });
        hasShown = true;
      }
    }
  }
  if (hasShown) {
    relist(state, port);
  }
}

export type { CarriedView };
export { endRow, relist, showCarriedRows, UNAVAILABLE_SUMMARY, viewOf };
