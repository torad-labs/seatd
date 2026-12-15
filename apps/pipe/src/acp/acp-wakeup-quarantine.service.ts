import type { WakeupTranscriptStep } from "./acp.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupMessageStep } from "./acp-wakeup-message.policy.ts";
import { noteTaskReport, type TaskReports } from "./acp-wakeup-reports.service.ts";

/*
 * Which task names `agy` writes of are not this connection's to act on by the name alone. `agy`'s transcript goes on
 * across connections, so a step may speak of a command an earlier connection started, whose row is carried
 * (`acp-carried-launches.service.ts`), under a name no call of this connection was tied to; and a name more than
 * one launch of this connection claims is no one call's. Such a name is set aside before anything is guessed for it:
 * it is not taken for the one command that happens to be open, it opens no row, and nothing said of it is kept to be
 * applied to whatever task bears the name later. A name this connection's own ledger or witness ties to a call is
 * that call's, whatever an earlier connection called the same.
 */

/** Whether what `agy` says of the task name is set aside: nothing of this connection is tied to the name exactly. */
function isQuarantinedTask(session: AcpSessionState, name: string): boolean {
  const { live } = session;
  if (live === undefined || live.drawer.callOfTask(name) !== undefined) {
    return false;
  }
  return live.drawer.isTaskContested(name) || session.deps.carriedLaunches?.isCarriedName(name) === true;
}

/** Whether a result read from the transcript says a task went to the background under a name that is set aside. */
function isQuarantinedResult(session: AcpSessionState, step: WakeupTranscriptStep): boolean {
  if (step.kind !== "tool_result" || step.status !== "RUNNING" || step.backgroundTaskId === undefined) {
    return false;
  }
  if (!isQuarantinedTask(session, step.backgroundTaskId)) {
    return false;
  }
  const generation = session.live?.connection.generation ?? "unknown";
  session.deps.log(
    `seatd-pipe: a backgrounded result was set aside (generation=${generation} result=quarantined): its task ` +
      "name is an earlier connection's, or no one call's",
  );
  return true;
}

/** Reads what `agy` reports of a task, with what it says of a name that is set aside kept for no later task. */
function noteReport(session: AcpSessionState, reports: TaskReports, step: WakeupMessageStep): void {
  const { live, deps } = session;
  if (live === undefined) {
    return;
  }
  const isSetAside = (name: string): boolean => isQuarantinedTask(session, name);
  noteTaskReport(
    reports,
    { drawer: live.drawer, isSetAside, log: (line: string): void => deps.log(line) },
    step,
  );
}

export { isQuarantinedResult, noteReport };
