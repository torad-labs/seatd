import { activityOfRow, type SeatRow } from "@seatd/protocol/verb-results-roster";

/*
 * Pure Desktop stream-json frame builders and control-request parsing for `seatd` child seats projected into
 * Claude Desktop's background subagent pane (`task_started`, `task_progress`, `task_notification`,
 * `background_tasks_changed`, and `stop_task` interception for daemon-owned task IDs).
 */

const CHILD_TASK_PREFIX = "seatd:";
const SUBAGENT_TYPE = "seatd-seat";

interface TrackedChildSeat {
  /** Drawer key; a legacy name is display-only. Stop uses the separately bound roster episode. */
  readonly key: string;
  readonly episodeId: string | undefined;
  readonly description: string;
  readonly activity: string;
  readonly work: string | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringProperty(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (record === undefined) {
    return undefined;
  }
  const value = record[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function wireJson(entries: readonly (readonly [string, unknown])[]): string {
  const result: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return JSON.stringify(result);
}

function descriptionOfSeat(row: SeatRow): string {
  if (row.work !== undefined && row.work.length > 0) {
    return `${row.seat}: ${row.work}`;
  }
  return row.seat;
}

function progressSummaryOfSeat(row: SeatRow): string {
  const activity = activityOfRow(row);
  if (row.work !== undefined && row.work.length > 0) {
    return `${activity} · ${row.work}`;
  }
  return activity;
}

interface ExitOutcome {
  readonly status: "completed" | "failed" | "stopped";
  readonly summary: string;
}

/** What a task shows when its seat leaves the roster with nothing to say how it ended. */
const UNREPORTED_END_SUMMARY = "Seat no longer listed as running; its exit status was not reported";

/**
 * The terminal claim the evidence supports, or undefined when it supports none. A confirmed Stop delivery with the
 * seat gone is `stopped`, said no more strongly than delivery and removal. Otherwise only the roster's own exit code
 * or signal speaks; a gone row, or an exit with neither, proves no completion, failure or stop, because a Stop can fail
 * to deliver after the program was already signalled.
 */
function exitOutcomeOfSeat(row: SeatRow | undefined, isStopConfirmed: boolean): ExitOutcome | undefined {
  if (isStopConfirmed) {
    return { status: "stopped", summary: "Stop delivered from Desktop; the seat has ended" };
  }
  if (row?.signal !== undefined) {
    return { status: "stopped", summary: `Seat stopped by signal ${row.signal}` };
  }
  if (row?.exitCode === 0) {
    return { status: "completed", summary: "Seat exited cleanly" };
  }
  if (row?.exitCode !== undefined) {
    return { status: "failed", summary: `Seat exited with code ${row.exitCode}` };
  }
  return undefined;
}

function childTaskStartedLine(
  entry: TrackedChildSeat,
  options: { readonly sessionId: string; readonly uuid: string },
): string {
  const taskId = `${CHILD_TASK_PREFIX}${entry.key}`;
  return wireJson([
    ["type", "system"],
    ["subtype", "task_started"],
    ["task_id", taskId],
    ["tool_use_id", taskId],
    ["task_type", "local_agent"],
    ["description", entry.description],
    ["subagent_type", SUBAGENT_TYPE],
    ["is_backgrounded", true],
    ["uuid", options.uuid],
    ["session_id", options.sessionId],
  ]);
}

function childTaskProgressLine(
  entry: TrackedChildSeat,
  options: { readonly sessionId: string; readonly uuid: string; readonly summary: string },
): string {
  const taskId = `${CHILD_TASK_PREFIX}${entry.key}`;
  return wireJson([
    ["type", "system"],
    ["subtype", "task_progress"],
    ["task_id", taskId],
    ["tool_use_id", taskId],
    ["task_type", "local_agent"],
    ["description", entry.description],
    ["is_backgrounded", true],
    ["summary", options.summary],
    ["uuid", options.uuid],
    ["session_id", options.sessionId],
  ]);
}

function childTaskNotificationLine(options: {
  readonly seat: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly summary: string;
  readonly sessionId: string;
  readonly uuid: string;
}): string {
  const taskId = `${CHILD_TASK_PREFIX}${options.seat}`;
  return wireJson([
    ["type", "system"],
    ["subtype", "task_notification"],
    ["task_id", taskId],
    ["tool_use_id", taskId],
    ["task_type", "local_agent"],
    ["status", options.status],
    ["is_backgrounded", true],
    ["summary", options.summary],
    ["uuid", options.uuid],
    ["session_id", options.sessionId],
  ]);
}

function childBackgroundTasksLine(
  active: readonly TrackedChildSeat[],
  options: { readonly sessionId: string; readonly uuid: string },
): string {
  const tasks = active.map((entry) =>
    Object.fromEntries([
      ["task_id", `${CHILD_TASK_PREFIX}${entry.key}`],
      ["task_type", "local_agent"],
      ["description", entry.description],
    ]),
  );
  return wireJson([
    ["type", "system"],
    ["subtype", "background_tasks_changed"],
    ["tasks", tasks],
    ["uuid", options.uuid],
    ["session_id", options.sessionId],
  ]);
}

function stopTaskAckLine(requestId: string): string {
  return JSON.stringify({
    type: "control_response",
    response: Object.fromEntries([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", {}],
    ]),
  });
}

function stopTaskErrorLine(requestId: string, error: string): string {
  return JSON.stringify({
    type: "control_response",
    response: Object.fromEntries([
      ["subtype", "error"],
      ["request_id", requestId],
      ["error", error],
    ]),
  });
}

function parseStopSeatRequest(
  line: string,
): { readonly requestId: string; readonly seat: string } | undefined {
  if (!(line.includes("stop_task") && line.includes(CHILD_TASK_PREFIX))) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!isPlainRecord(parsed) || stringProperty(parsed, "type") !== "control_request") {
    return undefined;
  }
  const requestId = stringProperty(parsed, "request_id");
  const { request } = parsed;
  if (requestId === undefined || !isPlainRecord(request)) {
    return undefined;
  }
  if (stringProperty(request, "subtype") !== "stop_task") {
    return undefined;
  }
  const taskId = stringProperty(request, "task_id");
  if (taskId === undefined || !taskId.startsWith(CHILD_TASK_PREFIX)) {
    return undefined;
  }
  const seat = taskId.slice(CHILD_TASK_PREFIX.length);
  if (seat.length === 0) {
    return undefined;
  }
  return { requestId, seat };
}

export type { TrackedChildSeat };
export {
  CHILD_TASK_PREFIX,
  childBackgroundTasksLine,
  childTaskNotificationLine,
  childTaskProgressLine,
  childTaskStartedLine,
  descriptionOfSeat,
  exitOutcomeOfSeat,
  isPlainRecord,
  parseStopSeatRequest,
  progressSummaryOfSeat,
  stopTaskAckLine,
  stopTaskErrorLine,
  stringProperty,
  UNREPORTED_END_SUMMARY,
};
