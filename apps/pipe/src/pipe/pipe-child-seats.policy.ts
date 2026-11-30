import { activityOfRow, type SeatRow } from "@seatd/protocol/verb-results-roster";

/*
 * Pure Desktop stream-json frame builders and control-request parsing for `seatd` child seats projected into
 * Claude Desktop's background subagent pane (`task_started`, `task_progress`, `task_notification`,
 * `background_tasks_changed`, and `stop_task` interception for `seatd:<seat>`).
 */

const CHILD_TASK_PREFIX = "seatd:";
const SUBAGENT_TYPE = "seatd-seat";

interface TrackedChildSeat {
  readonly seat: string;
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

function exitOutcomeOfSeat(row: SeatRow | undefined): {
  readonly status: "completed" | "failed" | "stopped";
  readonly summary: string;
} {
  if (row === undefined) {
    return { status: "completed", summary: "Seat exited" };
  }
  if (row.signal !== undefined) {
    return { status: "stopped", summary: `Seat stopped by signal ${row.signal}` };
  }
  if (row.exitCode === 0 || row.exitCode === undefined) {
    return { status: "completed", summary: "Seat exited cleanly" };
  }
  return { status: "failed", summary: `Seat exited with code ${row.exitCode}` };
}

function childTaskStartedLine(
  entry: TrackedChildSeat,
  options: { readonly sessionId: string; readonly uuid: string },
): string {
  const taskId = `${CHILD_TASK_PREFIX}${entry.seat}`;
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
  const taskId = `${CHILD_TASK_PREFIX}${entry.seat}`;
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
      ["task_id", `${CHILD_TASK_PREFIX}${entry.seat}`],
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
};
