import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import {
  backgroundTasksChangedFrame,
  taskNotificationFrame,
  taskProgressFrame,
  taskStartedFrame,
} from "./acp-control-frames.policy.ts";
import { isJsonRecord } from "./acp-json.policy.ts";

/*
 * What a task's row tells Desktop. Desktop keeps a `shell_pid` it is given for its low-memory tracker, which may end
 * that process, so a row names no process at all.
 */

const CONTEXT = { uuid: (): string => "uuid-1", sessionId: "session-1" };
const NAMES_A_PID = /pid/iu;
const ROW = {
  taskId: "row-1",
  toolUseId: "call-1",
  taskType: "local_bash",
  description: "Watch the build",
  subagentType: undefined,
  isBackgrounded: true,
  summary: "Still building",
} as const;

/** Every key of a frame, at any depth. */
function keysOf(value: unknown): readonly string[] {
  if (Array.isArray(value)) {
    return value.flatMap(keysOf);
  }
  if (!isJsonRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}

const ROW_FRAMES: readonly (readonly [string, JsonRecord])[] = [
  ["task_started", taskStartedFrame(CONTEXT, ROW)],
  ["task_progress", taskProgressFrame(CONTEXT, ROW)],
  ["task_notification", taskNotificationFrame(CONTEXT, { ...ROW, status: "stopped" })],
  ["background_tasks_changed", backgroundTasksChangedFrame(CONTEXT, [ROW])],
];

test.each(ROW_FRAMES)("a %s frame names no process id", (subtype, frame) => {
  expect(frame.subtype).toBe(subtype);
  expect(keysOf(frame).filter((key) => NAMES_A_PID.test(key))).toEqual([]);
});
