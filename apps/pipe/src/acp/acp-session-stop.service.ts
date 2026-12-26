import type { JsonRecord } from "./acp.types.ts";
import { stopCarriedRow } from "./acp-carried-stop.service.ts";
import { stopCommandTask } from "./acp-command-task-stop.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { diagnosticIdOf } from "./acp-input-admission.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { stopOwnedSchedule } from "./acp-owned-schedule-mcp.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import type { AgyStop } from "./acp-session-stop.policy.ts";
import { ANSWER_WITHIN_MS, answerStop, noteStop, type RowStop } from "./acp-stop-answer.service.ts";
import { endingSubagent, endingTask, endsOnceMade, stopConfirmMsOf } from "./acp-stop-by-agy.service.ts";
import { endGoingOn } from "./acp-subagent-end.service.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";
import type { StopTarget } from "./acp-turn-stop.service.ts";

/*
 * Desktop's `stop_task`. Desktop ends the row the moment it is answered with success, and until it is answered at all
 * shows the row as stopped, a guess it takes back only when the row is listed to it again
 * (`acp-session-stop.policy.ts`). So every answer but that of a task whose end was seen or told is followed at once by
 * the list of rows still running.
 *
 * A command is stopped through the witness of the connection that ran it (`acp-command-task-stop.service.ts`). What
 * its Stop did not end the person is asked about, and one still undecided when Desktop would wait no longer is answered
 * with success and its row listed again: the question stays, and what they choose is done then.
 *
 * A subagent is stopped in the conversation its spawn named: its own hooks end it at its next step, and only the driver
 * can confirm that it ended: the end of its spawn's own call (`acp-subagent-cancel.service.ts`). One that takes no step
 * soon is ended by `agy`'s own tool, or with its process (`acp-subagent-end.service.ts`). Desktop waits only so long for
 * an answer, so a stop still being carried out by then is answered with success and its row listed again. The row's one
 * end is whatever the driver confirms; a report read from the parent's transcript confirms nothing. A second Stop of
 * it within that wait joins the wait.
 *
 * A schedule seatd-pipe keeps is cancelled outright and succeeds. One `agy` keeps, and a workflow run, only `agy` can
 * end: it is asked to (`acp-stop-by-agy.service.ts`), as it is for a subagent of a kind it names no conversation of.
 *
 * A stop updates only the drawer of the session it was asked of, never that session's replacement.
 *
 * A row no open drawer has may be a command's that outlived the connection it was started on. Its Stop is made
 * through the folder that connection's witness recorded it in, and by its row alone
 * (`acp-carried-launches.service.ts`).
 */

/** Stops `agy` is making and whose end is being waited for, by the session and task they are of. */
const confirming = new WeakMap<LiveSession, Map<string, Promise<AgyStop>>>();

/** A stop of the task, joining one that is still waited for. */
async function joinStop(stop: RowStop, make: () => Promise<AgyStop>): Promise<AgyStop> {
  const waiting = confirming.get(stop.live) ?? new Map<string, Promise<AgyStop>>();
  confirming.set(stop.live, waiting);
  let outcome = waiting.get(stop.taskId);
  if (outcome === undefined) {
    outcome = make().finally((): void => {
      waiting.delete(stop.taskId);
    });
    waiting.set(stop.taskId, outcome);
  }
  return await outcome;
}

/** A Stop of a subagent, with what its row is called. */
interface SubagentRowStop extends RowStop {
  readonly description: string;
}

/**
 * Has the subagent end at its next step and waits, up to a deadline, for the driver to confirm that it ended
 * (`acp-subagent-cancel.service.ts`). From then on, only the end the driver confirms is this stop. One that goes on is
 * ended another way (`acp-subagent-end.service.ts`), and the row of one that `agy` runs no more ends here.
 */
async function cancelAndConfirm(
  state: AcpSessionState,
  stop: SubagentRowStop,
  conversationId: string,
): Promise<AgyStop> {
  const { live, taskId, description } = stop;
  const made = await live.drawer.cancelSubagent(taskId, {
    tell: (): boolean => live.connection.stopSubagent(conversationId),
    withinMs: stopConfirmMsOf(state),
  });
  if (made.outcome === "unsent") {
    live.drawer.endStoppedTask(taskId);
    return "gone";
  }
  const { lateEnd: ended } = made;
  if (ended !== undefined) {
    // Not an immediate reply still under way: the request is answered, and the subagent may outlive the session.
    void ended.then(
      (hasEnded: boolean): void => {
        let outcome = "connection_closed";
        if (hasEnded) {
          outcome = "told_ended";
        }
        noteStop(state, stop, { event: "settled", owner: "subagent", outcome });
      },
      (error: unknown): void => {
        state.deps.log(
          `seatd-pipe: stop_task ${taskId}: its late end was not noted (${describeError(error)})`,
        );
      },
    );
    return await endGoingOn(state, { live, taskId, description, conversationId, ended });
  }
  return made.outcome;
}

/** Has `agy` end what only it can, joining a stop of it that is still waiting. */
async function stopByAgy(state: AcpSessionState, stop: RowStop, words: string): Promise<AgyStop> {
  return await joinStop(stop, async () => {
    const { live, taskId } = stop;
    if (await endsOnceMade(state, live, { taskId, make: (): void => live.connection.act(words) })) {
      return "stopped";
    }
    return "asked";
  });
}

/**
 * Stops a subagent once `agy` names its conversation. The request is answered then, or once nothing looks for the name
 * any more, or it waited as long as Desktop does; the stop is made when the name comes all the same, and what it came to
 * is then only noted.
 */
function stopOnceNamed(state: AcpSessionState, stop: SubagentRowStop): Promise<void> {
  const answered = Promise.withResolvers<void>();
  const limit = waitOnTimer(timerOf(state.deps), ANSWER_WITHIN_MS);
  let isAnswered = false;
  const settle = (outcome: AgyStop): void => {
    if (isAnswered) {
      noteStop(state, stop, { event: "settled", owner: "subagent", outcome });
      return;
    }
    isAnswered = true;
    limit.cancel();
    answerStop(state, stop, { owner: "subagent", outcome });
    answered.resolve();
  };
  const tell = (): void => {
    if (!isAnswered) {
      settle("waiting");
    }
  };
  void limit.done.then(tell, state.deps.log);
  stop.live.drawer.stopSubagentWhenKnown(stop.taskId, {
    stop: (conversationId: string): void =>
      trackImmediate(state, joinStop(stop, () => cancelAndConfirm(state, stop, conversationId)).then(settle)),
    tell,
    abandon: (): void => settle("gone"),
  });
  return answered.promise;
}

/** Answers the Stop with what it came to, or as still being carried out once Desktop would wait no longer. */
async function answerInTime(state: AcpSessionState, stop: RowStop, made: Promise<AgyStop>): Promise<void> {
  const limit = waitOnTimer(timerOf(state.deps), ANSWER_WITHIN_MS);
  const outcome = await Promise.race([made, limit.done.then((): AgyStop => "pending")]);
  limit.cancel();
  answerStop(state, stop, { owner: "subagent", outcome });
}

async function stopSubagentTask(
  state: AcpSessionState,
  asked: RowStop,
  target: Extract<StopTarget, { readonly kind: "subagent" }>,
): Promise<void> {
  const { conversationId, description, isNamed } = target;
  const stop: SubagentRowStop = { ...asked, description };
  if (conversationId !== undefined) {
    const made = joinStop(stop, () => cancelAndConfirm(state, stop, conversationId));
    await answerInTime(state, stop, made);
  } else if (isNamed) {
    await stopOnceNamed(state, stop);
  } else {
    await answerInTime(state, stop, stopByAgy(state, stop, endingSubagent({ description })));
  }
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
    answerStop(state, { ...identity, rowId: "" }, { owner: "none", outcome: "malformed" });
    return;
  }
  const { live } = state;
  if (stopOwnedSchedule(state, rowId)) {
    answerStop(state, { ...identity, rowId, taskId: rowId }, { owner: "owned_schedule", outcome: "stopped" });
    return;
  }
  const target = live?.drawer.taskToStop(rowId);
  if (live === undefined || target === undefined || target.kind === "not_found") {
    if (live?.drawer.workOfRow(rowId)?.kind === "subagent") {
      answerStop(state, { ...identity, rowId }, { owner: "subagent", outcome: "gone" });
      return;
    }
    // No open drawer has the row. It may be a command's that outlived the connection it was started on.
    if (!(await stopCarriedRow(state, { ...identity, rowId }))) {
      answerStop(state, { ...identity, rowId }, { owner: "none", outcome: "not_found" });
    }
    return;
  }
  const stop: RowStop = { ...identity, rowId, live, taskId: target.taskId };
  if (target.kind === "command") {
    await stopCommandTask(state, stop, target);
  } else if (target.kind === "subagent") {
    await stopSubagentTask(state, stop, target);
  } else {
    const outcome = await stopByAgy(state, stop, endingTask(target));
    answerStop(state, stop, { owner: target.kind, outcome });
  }
}

export { handleStopTaskControl };
