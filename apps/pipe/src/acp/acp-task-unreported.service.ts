import type { TrackedTaskMeta } from "./acp-task.types.ts";
import { confirmedEnd, type ExternalTaskCompletion } from "./acp-task-end.service.ts";
import { lifecycleOfName, logLifecycle } from "./acp-task-lifecycle.service.ts";
import type { TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { endFrameOf } from "./acp-turn-tasks.service.ts";

/*
 * A row told that its command no longer runs, with no terminal status (`acp-task-unconfirmed.service.ts`), was told
 * no end: nobody had said how the command ended. When `agy` says so after all, that is the command's own outcome, and
 * it is told as the row's one end, however long after the row left the list it comes. The report owed is the ended
 * command's, whatever the name has been tied to since: that command exited before anything newer bore its name, so
 * the first report of the name after its end is of it. It is asked before any row the name may mean now, so a report
 * ends the row of the command it was made for and never a newer one's. Both ways `agy` reports a command are asked:
 * its transcript's report of a task, by the task's name, and the driver's word on a call, by the call's id, which
 * is how a command whose turn was interrupted is known, and by the name of the task `agy` left of that call. A closed
 * drawer is owed nothing: no row of it is drawn again.
 */

/** A row told that its command no longer runs, with no terminal status: what it was, and whose. */
interface UnreportedEnd {
  readonly tracked: TrackedTaskMeta & { readonly rowId: string };
  readonly record: TaskLifecycle;
}

/** Each drawer's rows ended unreported, by name. */
const unreportedEnds = new WeakMap<DrawerState, Map<string, UnreportedEnd>>();

function endsOf(state: DrawerState): Map<string, UnreportedEnd> {
  let ends = unreportedEnds.get(state);
  if (ends === undefined) {
    ends = new Map();
    unreportedEnds.set(state, ends);
  }
  return ends;
}

/**
 * Keeps what the row was as it is about to be told `end`, when that is that its command no longer runs. A row a stop
 * of this session signalled is told it stopped instead: that is a terminal status, its one end, and nothing is owed.
 */
function keepUnreportedEnd(state: DrawerState, taskId: string, end: ExternalTaskCompletion): void {
  const tracked = state.trackedTasks.get(taskId);
  const record = lifecycleOfName(state, taskId);
  const isUnreported = confirmedEnd(state, taskId, end)?.status === "unreported";
  if (tracked !== undefined && record !== undefined && isUnreported) {
    endsOf(state).set(taskId, { tracked, record });
  }
}

/** Nothing is owed once the drawer has closed. */
function forgetUnreportedEnds(state: DrawerState): void {
  endsOf(state).clear();
}

/** Tells `agy`'s report of a command whose row ended unreported as that row's one end: true when it was told. */
function endReportedLate(state: DrawerState, name: string, completion: ExternalTaskCompletion): boolean {
  const ends = endsOf(state);
  const ended = ends.get(name);
  if (ended === undefined || completion.status === "unreported") {
    return false;
  }
  ends.delete(name);
  let summary = completion.summary.trim();
  if (summary.length === 0) {
    summary = ended.tracked.description;
  }
  const end = { status: completion.status, summary };
  state.deps.writeLine(endFrameOf(state, { taskId: name, tracked: ended.tracked }, end));
  logLifecycle(state, {
    record: ended.record,
    outcome: `reported_${completion.status}_after_unreported_end`,
  });
  return true;
}

/**
 * Tells `agy`'s word on a call as the one end of each row of that call's invocation that ended unreported: its call's
 * row, owed by the call's id, and its task's, owed by the task's name. A name owed for another invocation is not told.
 */
function endCallReportedLate(
  state: DrawerState,
  record: TaskLifecycle,
  completion: ExternalTaskCompletion,
): void {
  for (const name of [record.faceId, record.alias]) {
    if (name !== undefined && endsOf(state).get(name)?.record === record) {
      endReportedLate(state, name, completion);
    }
  }
}

/** The uses of a call id that are owed an end, each once. */
function owedUsesOf(state: DrawerState, callId: string): readonly TaskLifecycle[] {
  const owed = new Set<TaskLifecycle>();
  for (const { record } of endsOf(state).values()) {
    if (record.hasCall && record.callId === callId) {
      owed.add(record);
    }
  }
  return [...owed];
}

export { endCallReportedLate, endReportedLate, forgetUnreportedEnds, keepUnreportedEnd, owedUsesOf };
