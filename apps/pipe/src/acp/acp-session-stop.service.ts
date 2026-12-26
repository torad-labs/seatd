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
import { answerStop, noteStop, type RowStop } from "./acp-stop-answer.service.ts";
import { endingSubagent, endingTask, endsOnceMade, stopConfirmMsOf } from "./acp-stop-by-agy.service.ts";
import type { StopTarget } from "./acp-turn-stop.service.ts";

/*
 * Desktop's `stop_task`. Desktop ends the row the moment it is answered with success, and until it is answered at all
 * shows the row as stopped, a guess it takes back only when the row is listed to it again
 * (`acp-session-stop.policy.ts`). So success is said only once the task's end was seen or told, and every other
 * answer is followed at once by the list of rows still running.
 *
 * A command is stopped through the witness of the connection that ran it (`acp-command-task-stop.service.ts`).
 *
 * A subagent is stopped in the conversation its spawn named: `agy` can end none from outside, so the subagent's own
 * hooks end it at its next step, and only the driver can confirm that it ended: the end of its spawn's own call
 * (`acp-subagent-cancel.service.ts`). Confirmed in time, the row has ended as stopped and the request succeeds. Not
 * confirmed, the request fails saying so, the row stays listed, and its one end is whatever the driver confirms later;
 * a report read from the parent's transcript confirms nothing. A second Stop of it within that wait joins the wait.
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

/**
 * Has `agy` end the subagent at its next step and waits, up to a deadline, for the driver to confirm that it ended
 * (`acp-subagent-cancel.service.ts`). From then on, only the end the driver confirms is this stop. A stop left waiting
 * is one not seen to take effect, and the row's one end is whatever the driver confirms of it afterwards.
 */
async function cancelAndConfirm(
  state: AcpSessionState,
  stop: RowStop,
  conversationId: string,
): Promise<AgyStop> {
  const { live, taskId } = stop;
  const made = await live.drawer.cancelSubagent(taskId, {
    tell: (): boolean => live.connection.stopSubagent(conversationId),
    withinMs: stopConfirmMsOf(state),
  });
  if (made.lateEnd !== undefined) {
    // Not an immediate reply still under way: the request is answered, and the subagent may outlive the session.
    void made.lateEnd.then(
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
 * any more; the stop is made when the name comes all the same, and what it came to is then only noted.
 */
function stopOnceNamed(state: AcpSessionState, stop: RowStop): Promise<void> {
  const answered = Promise.withResolvers<void>();
  let isAnswered = false;
  const settle = (outcome: AgyStop): void => {
    if (isAnswered) {
      noteStop(state, stop, { event: "settled", owner: "subagent", outcome });
      return;
    }
    isAnswered = true;
    answerStop(state, stop, { owner: "subagent", outcome });
    answered.resolve();
  };
  stop.live.drawer.stopSubagentWhenKnown(stop.taskId, {
    stop: (conversationId: string): void =>
      trackImmediate(state, joinStop(stop, () => cancelAndConfirm(state, stop, conversationId)).then(settle)),
    tell: (): void => {
      if (!isAnswered) {
        settle("waiting");
      }
    },
    abandon: (): void => settle("gone"),
  });
  return answered.promise;
}

async function stopSubagentTask(
  state: AcpSessionState,
  stop: RowStop,
  target: Extract<StopTarget, { readonly kind: "subagent" }>,
): Promise<void> {
  const { conversationId, description, isNamed } = target;
  if (conversationId !== undefined) {
    const outcome = await joinStop(stop, () => cancelAndConfirm(state, stop, conversationId));
    answerStop(state, stop, { owner: "subagent", outcome });
  } else if (isNamed) {
    await stopOnceNamed(state, stop);
  } else {
    answerStop(state, stop, {
      owner: "subagent",
      outcome: await stopByAgy(state, stop, endingSubagent(description)),
    });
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
