import type { WakeupTranscriptStep } from "./acp.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupMessageStep } from "./acp-wakeup-message.policy.ts";
import { noteTaskReport, type ReportResult, type TaskReports } from "./acp-wakeup-reports.service.ts";

/*
 * Which task names `agy` writes of are not this connection's to act on by the name alone. `agy`'s transcript goes on
 * across connections, so a step may speak of a command an earlier connection started, whose row is carried
 * (`acp-carried-launches.service.ts`); and a name more than one launch of this connection claims is no one call's.
 *
 * A `[Message]` gives a task's name and nothing of the connection or the launch it speaks of. So a name an earlier
 * connection's carried command bore identifies no one invocation here, whatever this connection has since tied to
 * the same name: a banner of the old command and a banner of the new one read alike. What is said of such a name is
 * set aside before anything is done with it: nothing is drawn on a row, no row is ended, nothing is kept to be
 * applied to a task that bears the name later, and `agy` is not taken to have woken for this connection
 * (`acp-wakeup.service.ts`). The name stays set aside after the carried row is gone, because what the old command
 * left in the transcript can still be read then. A command set aside from its own banner ends as one whose outcome
 * nobody reported does, on what its own witness sees of it.
 *
 * A result that says a task went to the background is set aside only while nothing of this connection is tied to its
 * name: it then opens no row, and is not taken for the one command that happens to be open. Once `agy` has tied the
 * name to a call of this connection over ACP, the result says of that call only what ACP said already.
 */

/**
 * The names an earlier connection's carried command was known by while this session ran, by session. There is one
 * for each command that outlived a connection of the session, so they are few.
 */
const earlierNames = new WeakMap<AcpSessionState, Set<string>>();

function earlierNamesOf(session: AcpSessionState): Set<string> {
  let names = earlierNames.get(session);
  if (names === undefined) {
    names = new Set();
    earlierNames.set(session, names);
  }
  return names;
}

/**
 * A connection begins: every name a carried row is shown under now is an earlier connection's, and stays one for
 * what this session reads later, whether or not the row is still carried then.
 */
function noteCarriedNames(session: AcpSessionState): void {
  const names = earlierNamesOf(session);
  for (const row of session.deps.carriedLaunches?.rows() ?? []) {
    names.add(row.toolUseId);
  }
}

/** Whether a row still recorded for an earlier connection is known by the name now; the name is then kept. */
function isCarriedNow(session: AcpSessionState, name: string): boolean {
  if (session.deps.carriedLaunches?.isCarriedName(name) !== true) {
    return false;
  }
  earlierNamesOf(session).add(name);
  return true;
}

/** Whether nothing of this connection is tied to the task name exactly, and the name is not one to guess for. */
function isQuarantinedTask(session: AcpSessionState, name: string): boolean {
  const { live } = session;
  if (live === undefined || live.drawer.callOfTask(name) !== undefined) {
    return false;
  }
  return live.drawer.isTaskContested(name) || isCarriedNow(session, name);
}

/**
 * Whether what a `[Message]` says of the task name is set aside: an earlier connection's carried command bore the
 * name, now or earlier in this session, whatever this connection has tied to it; or it is no one call's here.
 */
function isReportSetAside(session: AcpSessionState, name: string): boolean {
  const { live } = session;
  if (live === undefined) {
    return false;
  }
  if (earlierNamesOf(session).has(name) || isCarriedNow(session, name)) {
    return true;
  }
  return live.drawer.callOfTask(name) === undefined && live.drawer.isTaskContested(name);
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

/**
 * Reads what `agy` reports of a task, and says what came of it. Whose the report is is decided before anything is
 * done with it: one of a name that is set aside comes back `quarantined`, having changed and kept nothing.
 */
function noteReport(
  session: AcpSessionState,
  reports: TaskReports,
  step: WakeupMessageStep,
): ReportResult | undefined {
  const { live, deps } = session;
  if (live === undefined) {
    return undefined;
  }
  const isSetAside = (name: string): boolean => isReportSetAside(session, name);
  return noteTaskReport(
    reports,
    { drawer: live.drawer, isSetAside, log: (line: string): void => deps.log(line) },
    step,
  );
}

export { isQuarantinedResult, noteCarriedNames, noteReport };
