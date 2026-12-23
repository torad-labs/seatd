import type { JsonRecord } from "./acp.types.ts";
import { stopCarriedRow } from "./acp-carried-stop.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { diagnosticIdOf } from "./acp-input-admission.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { stopOwnedSchedule } from "./acp-owned-schedule-mcp.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import {
  STOP_SETTLE_MS,
  type StopVerdict,
  type SubagentStop,
  stopDiagnosticOf,
  stopReplyOf,
} from "./acp-session-stop.policy.ts";
import type { TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import { sleepOnTimer, timerOf } from "./acp-timer.service.ts";
import type { StopTarget } from "./acp-turn-stop.service.ts";

/*
 * Desktop's `stop_task`. Desktop ends the row the moment it is answered with success, and until it is answered at all
 * shows the row as stopped, a guess it takes back only when the row is listed to it again
 * (`acp-session-stop.policy.ts`). So success is said only once the task's end was seen or told, and every other
 * answer is followed at once by the list of rows still running.
 *
 * A command (`CommandStop`, `acp-session-deps.types.ts`), stopped through the witness of the connection that ran it:
 * - `stopped`, every process of the command seen to have ended: the task ends as stopped, and the request succeeds.
 * - `pending`, signalled and not seen to end while the stop waited: the request fails, saying so, and the task stays
 *   listed as running. What `agy` reports of it from then on, by its word on the call or its notice of the task, and
 *   before or after the watch sees the group gone, ends it once (`confirmedEnd`). A failure reads stopped, the signal's
 *   doing: it waits for the watch to confirm the whole group is gone. A cancellation reads stopped at once. A success
 *   reads completed at once: the command finished on its own before the signal took effect. A row the watch has
 *   already ended as stopped keeps that end, whatever `agy` reports after.
 * - `uncertain`, when the stop records cannot tell whether SIGTERM was sent before: nothing is sent now, the request
 *   fails saying so, and the task is not marked as stopped by anyone. Its end is what `agy` reports of it.
 * - anything else: nothing was signalled, the request fails saying why, and the task is left to what `agy` reports.
 *   One verified to have ended by itself (`none`) is never called stopped: its row ends with what `agy` says it did.
 *   The one exception is a command whose turn was interrupted from under it: nobody is left to report its end, so the
 *   group verified gone retires its row there, told that it no longer runs and no terminal status, while the request
 *   still fails as `none`.
 *
 * Either row of one invocation (its call's, and the task `agy` left of it) names the same launch and ends both.
 *
 * A subagent is cancelled by a notification to the conversation its spawn named, and only ACP can confirm that it
 * ended: the end of its spawn's own call. One deadline bounds the cancel's delivery to `agy` and that confirmation
 * together (`acp-subagent-cancel.service.ts`). Confirmed in time, the row has ended as stopped and the request
 * succeeds. Delivered and not confirmed, or not delivered because `agy` has stopped reading, the request fails
 * saying which, the row stays listed, and its one end is whatever ACP confirms later; a report read from the
 * parent's transcript confirms nothing. A second Stop of it within that wait joins the wait: one cancel is sent, not
 * two.
 *
 * A schedule seatd-pipe keeps is cancelled outright and succeeds. One `agy` keeps has no cancel to send, and neither
 * has a workflow run: ACP cancels only a whole prompt.
 *
 * A stop updates only the drawer of the session it was asked of, never that session's replacement.
 *
 * A row no open drawer has may be a command's that outlived the connection it was started on. Its Stop is made
 * through the folder that connection's witness recorded it in, and by its row alone
 * (`acp-carried-launches.service.ts`).
 */

/**
 * How long a subagent stop may take, its cancel's delivery to `agy` and `agy`'s confirmation of the end together: as
 * long as a command's exit is watched for.
 */
const DEFAULT_STOP_CONFIRM_MS = 2000;

/** One `stop_task`, as Desktop asked it. */
interface StopAsk {
  readonly requestId: string;
  readonly diagnosticId: string;
  /** The row Desktop named. */
  readonly rowId: string;
  /** The task behind the row, by the session's own name for it; none when the row is no task's. */
  readonly taskId?: string | undefined;
}

/** A `stop_task` of a row of the session that was live when it was asked. */
interface RowStop extends StopAsk {
  readonly live: LiveSession;
  readonly taskId: string;
}

/** Subagent stops whose cancel is being sent or whose end is being waited for, by the session and task they are of. */
const confirming = new WeakMap<LiveSession, Map<string, Promise<SubagentStop>>>();

function isRowStop(ask: StopAsk | RowStop): ask is RowStop {
  return "live" in ask;
}

function note(
  state: AcpSessionState,
  ask: StopAsk | RowStop,
  said: Pick<Parameters<typeof stopDiagnosticOf>[0], "event" | "owner" | "outcome" | "reply">,
): void {
  let { live } = state;
  if (isRowStop(ask)) {
    ({ live } = ask);
  }
  const { diagnosticId: requestId, taskId } = ask;
  state.deps.log(stopDiagnosticOf({ ...said, requestId, generation: live?.connection.generation, taskId }));
}

/**
 * Answers Desktop. After anything but success the rows still running are listed again, so the row Desktop took for
 * stopped when Stop was pressed is shown running at once, not at the session's next change.
 */
function answer(state: AcpSessionState, ask: StopAsk | RowStop, verdict: StopVerdict): void {
  const reply = stopReplyOf(ask.requestId, verdict, ask.taskId ?? ask.rowId);
  state.deps.writeLine(reply.frame);
  if (reply.kind !== "ok" && isRowStop(ask) && state.live === ask.live) {
    ask.live.drawer.relistBackgroundTasks();
  }
  note(state, ask, { event: "answered", owner: verdict.owner, outcome: verdict.outcome, reply: reply.kind });
}

/** The invocation and exact launch seen at the press, even if the call gives way to a task during the wait. */
interface CommandStop extends RowStop {
  readonly record: TaskLifecycle;
  readonly token: string;
}

function applyCommandStop(
  state: AcpSessionState,
  stop: CommandStop,
  how: "delivered" | "stopped" | "unreported",
): void {
  if (state.isClosed || state.live !== stop.live) {
    return;
  }
  const { drawer } = stop.live;
  const taskId = drawer.trackedCommandOf(stop.record, stop.token);
  if (taskId === undefined) {
    return;
  }
  if (how === "delivered") {
    drawer.noteStopPending(taskId);
  } else if (how === "stopped") {
    drawer.endStoppedTask(taskId);
  } else {
    drawer.endUnconfirmedTask(taskId);
  }
}

/**
 * The late end of a command that outlived its stop's wait. After a stop that signalled it, `agy` is left a moment to
 * report it first: a failure already reported can now be shown, since the group is gone. After a stop that
 * may or may not have signalled it, its exit is an end nobody reported: the row
 * is told that it no longer runs and leaves the list (`acp-task-unconfirmed.service.ts`), and is never called stopped.
 */
async function endOnceSeen(
  state: AcpSessionState,
  stop: CommandStop,
  late: { readonly ended: Promise<boolean>; readonly how: "stopped" | "unreported" },
): Promise<void> {
  const hasEnded = await late.ended;
  let outcome = "connection_closed";
  if (hasEnded) {
    outcome = "seen_ended";
  }
  note(state, stop, { event: "settled", owner: "command", outcome });
  if (!hasEnded) {
    return;
  }
  if (late.how === "stopped") {
    await sleepOnTimer(timerOf(state.deps), state.deps.stopSettleMs ?? STOP_SETTLE_MS);
  }
  applyCommandStop(state, stop, late.how);
}

/**
 * Stops through the witness of the connection that ran the command, which no other connection's calls reach. The
 * launch is the one the row's invocation was bound to; one that cannot be told from another is not stopped.
 */
async function stopCommandTask(
  state: AcpSessionState,
  stop: RowStop,
  target: Extract<StopTarget, { readonly kind: "command" }>,
): Promise<void> {
  const { launches } = stop.live.connection;
  const record = stop.live.drawer.lifecycleOfRow(stop.rowId);
  const token = target.launch;
  if (launches === undefined || record === undefined || token === undefined) {
    answer(state, stop, { owner: "command", outcome: "unidentified" });
    return;
  }
  if (token === "ambiguous" || token === "conflict") {
    answer(state, stop, { owner: "command", outcome: "ambiguous" });
    return;
  }
  const command = { ...stop, record, token };
  const result = await launches.stopCommand({
    taskId: target.taskId,
    token,
    noteDelivered: (): void => applyCommandStop(state, command, "delivered"),
  });
  if (result.outcome === "stopped") {
    applyCommandStop(state, command, "stopped");
    answer(state, stop, { owner: "command", outcome: "stopped" });
    return;
  }
  if (result.outcome !== "pending" && result.outcome !== "uncertain") {
    // Nothing was signalled. A group verified gone is the end of a command no one is left to report the end of.
    if (result.outcome === "none") {
      applyCommandStop(state, command, "unreported");
    }
    answer(state, stop, { owner: "command", outcome: result.outcome });
    return;
  }
  // Only a signal known to have been sent makes the exit that follows a stop.
  let how: "stopped" | "unreported" = "unreported";
  if (result.outcome === "pending") {
    how = "stopped";
  }
  const trackedId = stop.live.drawer.trackedCommandOf(record, token);
  const isRetired = trackedId === undefined;
  const isListed = stop.live.drawer.isCommandListed(record, token);
  answer(state, stop, { owner: "command", outcome: result.outcome, isRetired, isListed });
  // Not an immediate reply still under way: the request is answered, and a command may outlive the session.
  void endOnceSeen(state, command, { ended: result.ended, how }).catch((error: unknown): void => {
    state.deps.log(
      `seatd-pipe: stop_task ${stop.taskId}: its late end was not drawn (${describeError(error)})`,
    );
  });
}

/**
 * Sends the subagent's cancel and waits for ACP to confirm that subagent's end, the two within one deadline
 * (`acp-subagent-cancel.service.ts`): a cancel `agy` never reads is answered as not delivered, and is
 * not waited on. From the cancel on, only the end ACP confirms is this stop. A stop left waiting is one not seen to
 * take effect, and the row's one end is whatever ACP confirms of it afterwards.
 */
async function cancelAndConfirm(
  state: AcpSessionState,
  stop: RowStop,
  conversationId: string,
): Promise<Exclude<SubagentStop, "unnamed">> {
  const { live, taskId } = stop;
  const made = await live.drawer.cancelSubagent(taskId, {
    send: (): Promise<boolean> | undefined =>
      live.connection.notifyFlushed?.("session/cancel", { sessionId: conversationId }),
    withinMs: state.deps.stopConfirmMs ?? DEFAULT_STOP_CONFIRM_MS,
  });
  if (made.lateEnd !== undefined) {
    // Not an immediate reply still under way: the request is answered, and the subagent may outlive the session.
    void made.lateEnd.then(
      (hasEnded: boolean): void => {
        let outcome = "connection_closed";
        if (hasEnded) {
          outcome = "told_ended";
        }
        note(state, stop, { event: "settled", owner: "subagent", outcome });
      },
      (error: unknown): void => {
        state.deps.log(
          `seatd-pipe: stop_task ${taskId}: its late end was not noted (${describeError(error)})`,
        );
      },
    );
  }
  return made.outcome;
}

/** Stops the subagent in the conversation `agy` named for it, joining a stop of it that is still waiting. */
async function stopSubagentTask(
  state: AcpSessionState,
  stop: RowStop,
  conversationId: string,
): Promise<void> {
  const waiting = confirming.get(stop.live) ?? new Map<string, Promise<SubagentStop>>();
  confirming.set(stop.live, waiting);
  let outcome = waiting.get(stop.taskId);
  if (outcome === undefined) {
    outcome = cancelAndConfirm(state, stop, conversationId).finally((): void => {
      waiting.delete(stop.taskId);
    });
    waiting.set(stop.taskId, outcome);
  }
  answer(state, stop, { owner: "subagent", outcome: await outcome });
}

/** Answers Desktop for the particular task it named. */
async function handleStopTaskControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const identity = { requestId, diagnosticId: diagnosticIdOf(request, requestId) };
  const rowId = stringField(request, "task_id");
  if (rowId === undefined || rowId.length === 0) {
    answer(state, { ...identity, rowId: "" }, { owner: "none", outcome: "malformed" });
    return;
  }
  const { live } = state;
  if (stopOwnedSchedule(state, rowId)) {
    answer(state, { ...identity, rowId, taskId: rowId }, { owner: "owned_schedule", outcome: "stopped" });
    return;
  }
  const target = live?.drawer.taskToStop(rowId);
  if (live === undefined || target === undefined || target.kind === "not_found") {
    // No open drawer has the row. It may be a command's that outlived the connection it was started on.
    if (!(await stopCarriedRow(state, { ...identity, rowId }))) {
      answer(state, { ...identity, rowId }, { owner: "none", outcome: "not_found" });
    }
    return;
  }
  const stop: RowStop = { ...identity, rowId, live, taskId: target.taskId };
  if (target.kind === "native_schedule" || target.kind === "workflow") {
    answer(state, stop, { owner: target.kind, outcome: "uncancellable" });
    return;
  }
  if (target.kind === "command") {
    await stopCommandTask(state, stop, target);
    return;
  }
  if (target.conversationId === undefined) {
    live.drawer.stopSubagentWhenKnown(target.taskId, {
      stop: (conversationId: string): void =>
        trackImmediate(state, stopSubagentTask(state, stop, conversationId), { requestId }),
      abandon: (): void => answer(state, stop, { owner: "subagent", outcome: "unnamed" }),
    });
    return;
  }
  await stopSubagentTask(state, stop, target.conversationId);
}

export { handleStopTaskControl };
