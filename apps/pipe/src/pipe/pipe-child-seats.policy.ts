import { activityOfRow, type SeatRow } from "@seatd/protocol/verb-results-roster";
import {
  backgroundTasksChangedFrame,
  controlError,
  controlOk,
  taskNotificationFrame,
  taskProgressFrame,
  taskStartedFrame,
} from "../acp/acp-control-frames.policy.ts";
import type { FrameContext } from "../acp/acp-frames.policy.ts";
import { parseJsonRecordLine, recordField, stringField } from "../acp/acp-json.policy.ts";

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

/** An exit as the roster or a Stop's answer states it: a code, a signal's number, or neither. */
interface ExitEvidence {
  readonly exitCode: number | undefined;
  readonly signal: number | undefined;
}

/**
 * Only observed exit evidence ends a task, and it says only what was observed. A delivered Stop is not evidence of an
 * exit, nor of why one happened, since the process may have ended on its own or by another signal: a missing row, or
 * one with no code or signal, ends nothing.
 */
function exitOutcomeOfSeat(evidence: ExitEvidence | undefined): ExitOutcome | undefined {
  if (evidence?.signal !== undefined) {
    return { status: "stopped", summary: `Seat stopped by signal ${evidence.signal}` };
  }
  if (evidence?.exitCode === 0) {
    return { status: "completed", summary: "Seat exited cleanly" };
  }
  if (evidence?.exitCode !== undefined) {
    return { status: "failed", summary: `Seat exited with code ${evidence.exitCode}` };
  }
  return undefined;
}

/** What every line about one child seat's task says of it. */
function taskOf(key: string): {
  readonly taskId: string;
  readonly toolUseId: string;
  readonly taskType: "local_agent";
  readonly isBackgrounded: true;
} {
  const taskId = `${CHILD_TASK_PREFIX}${key}`;
  return { taskId, toolUseId: taskId, taskType: "local_agent", isBackgrounded: true };
}

function childTaskStartedLine(context: FrameContext, { key, description }: TrackedChildSeat): string {
  return JSON.stringify(
    taskStartedFrame(context, { ...taskOf(key), description, subagentType: SUBAGENT_TYPE }),
  );
}

function childTaskProgressLine(
  context: FrameContext,
  { key, description }: TrackedChildSeat,
  summary: string,
): string {
  return JSON.stringify(taskProgressFrame(context, { ...taskOf(key), description, summary }));
}

function childTaskNotificationLine(context: FrameContext, key: string, outcome: ExitOutcome): string {
  return JSON.stringify(taskNotificationFrame(context, { ...taskOf(key), ...outcome }));
}

function childBackgroundTasksLine(context: FrameContext, active: Iterable<TrackedChildSeat>): string {
  const tasks = Array.from(active, ({ key, description }) => ({ ...taskOf(key), description }));
  return JSON.stringify(backgroundTasksChangedFrame(context, tasks));
}

function stopTaskAckLine(requestId: string): string {
  return JSON.stringify(controlOk(requestId));
}

function stopTaskErrorLine(requestId: string, error: string): string {
  return JSON.stringify(controlError(requestId, error));
}

function parseStopSeatRequest(
  line: string,
): { readonly requestId: string; readonly seat: string } | undefined {
  if (!(line.includes("stop_task") && line.includes(CHILD_TASK_PREFIX))) {
    return undefined;
  }
  const parsed = parseJsonRecordLine(line);
  const requestId = stringField(parsed, "request_id");
  if (requestId === undefined || stringField(parsed, "type") !== "control_request") {
    return undefined;
  }
  const request = recordField(parsed, "request");
  if (stringField(request, "subtype") !== "stop_task") {
    return undefined;
  }
  const taskId = stringField(request, "task_id");
  if (taskId === undefined || !taskId.startsWith(CHILD_TASK_PREFIX)) {
    return undefined;
  }
  const seat = taskId.slice(CHILD_TASK_PREFIX.length);
  if (seat.length === 0) {
    return undefined;
  }
  return { requestId, seat };
}

export type { ExitEvidence, ExitOutcome, TrackedChildSeat };
export {
  CHILD_TASK_PREFIX,
  childBackgroundTasksLine,
  childTaskNotificationLine,
  childTaskProgressLine,
  childTaskStartedLine,
  descriptionOfSeat,
  exitOutcomeOfSeat,
  parseStopSeatRequest,
  progressSummaryOfSeat,
  stopTaskAckLine,
  stopTaskErrorLine,
  UNREPORTED_END_SUMMARY,
};
