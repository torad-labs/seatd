import { CARRIED_LABEL, GONE_SUMMARY } from "./acp-carried-launches.policy.ts";
import {
  backgroundTasksChangedFrame,
  taskNotificationFrame,
  taskProgressFrame,
  taskStartedFrame,
} from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import type { FrameContext } from "./acp-frames.policy.ts";
import type { CarriedLaunches, CarriedRow, CarriedState } from "./acp-session-deps.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * The rows of commands that outlived the `agy` connection they were started on (`acp-carried-launches.policy.ts`):
 * its `agy` was lost, the conversation was cleared, or the launcher was closed and the session resumed. The change of
 * connection tells Desktop nothing of such a row and signals nothing. When the next `agy` is open the row is shown
 * again under the id it had, as what the operating system says of its command now:
 *
 * - still running, as the very process its launch record names: the row is listed, and its Stop is made on that
 *   process's group alone, through the folder the launch was recorded in;
 * - verified to have exited: the row ends once, never as a success, saying its outcome was not reported;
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
  /** The watch saw the command gone while a Stop was being made. */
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
  return row.description ?? CARRIED_LABEL;
}

/** Lists the running rows again, the carried ones among them, on the open drawer or with none open. */
function relist(state: AcpSessionState, port: CarriedLaunches): void {
  if (state.live !== undefined) {
    state.live.drawer.relistBackgroundTasks();
    return;
  }
  state.deps.writeLine(backgroundTasksChangedFrame(contextOf(state), port.listed()));
}

/** Tells the row its one end and forgets it. */
function endRow(
  state: AcpSessionState,
  port: CarriedLaunches,
  ended: { readonly row: CarriedRow; readonly summary: string },
): void {
  const { row } = ended;
  const view = viewOf(state, row.rowId);
  if (view.isEnded || state.isClosed) {
    return;
  }
  view.isEnded = true;
  state.deps.writeLine(
    taskNotificationFrame(contextOf(state), {
      taskId: row.rowId,
      toolUseId: row.toolUseId,
      taskType: row.taskType,
      isBackgrounded: true,
      status: "stopped",
      summary: ended.summary,
    }),
  );
  port.forget(row.rowId);
  relist(state, port);
}

/** The one end of a carried command a Stop of this session ended. */
const STOPPED_SUMMARY = "Stopped";

/** The words of a Stop made on the row, or of an exit nobody stopped. */
function endSummaryOf(view: CarriedView): typeof STOPPED_SUMMARY | typeof GONE_SUMMARY {
  if (view.isSignalled) {
    return STOPPED_SUMMARY;
  }
  return GONE_SUMMARY;
}

/** Watches the row's command, signalling nothing, and ends the row when the command is seen gone. */
function watchRow(state: AcpSessionState, port: CarriedLaunches, row: CarriedRow): void {
  const view = viewOf(state, row.rowId);
  const ended = port.watch(row.rowId);
  if (view.isWatched || ended === undefined) {
    return;
  }
  view.isWatched = true;
  ended
    .then((isGone: boolean): void => {
      view.isWatched = false;
      if (isGone && view.isStopping) {
        // The Stop being made watches the same command: what it answers decides the words of the row's end.
        view.isSeenGone = true;
      } else if (isGone) {
        endRow(state, port, { row, summary: endSummaryOf(view) });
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

/** Shows the row under the id it had, as what was found of its command. */
function draw(
  state: AcpSessionState,
  port: CarriedLaunches,
  shown: { readonly row: CarriedRow; readonly found: CarriedState },
): void {
  const { row, found } = shown;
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
  if (found.kind === "gone") {
    endRow(state, port, { row, summary: GONE_SUMMARY });
    return;
  }
  port.list({ taskId: row.rowId, taskType: row.taskType, description: descriptionOf(row) });
  if (found.kind === "unresolved") {
    sayUnresolved(state, row, found.words);
    return;
  }
  watchRow(state, port, row);
}

/**
 * Shows, on the connection just opened, every row a command of an earlier connection still has. A row is shown once
 * for each connection, so opening again changes nothing; what was found of its command is read anew each time.
 */
async function showCarriedRows(state: AcpSessionState): Promise<void> {
  const port = state.deps.carriedLaunches;
  const generation = state.live?.connection.generation;
  if (port === undefined) {
    return;
  }
  const due = port.rows().filter((row) => {
    const view = viewOf(state, row.rowId);
    return !(view.isEnded || (view.isShown && view.shownOn === generation));
  });
  const states = await Promise.all(due.map((row) => port.stateOf(row.rowId)));
  let hasShown = false;
  for (const [index, row] of due.entries()) {
    const found = states[index];
    if (found !== undefined && !state.isClosed) {
      viewOf(state, row.rowId).shownOn = generation;
      draw(state, port, { row, found });
      hasShown = true;
    }
  }
  if (hasShown && !state.isClosed) {
    relist(state, port);
  }
}

export type { CarriedView };
export { endRow, relist, STOPPED_SUMMARY, showCarriedRows, viewOf };
