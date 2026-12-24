import { expect, test } from "bun:test";
import type { JsonRecord, ToolCard } from "./acp.types.ts";
import {
  backgroundTasksChangedFrame,
  canUseToolRequest,
  taskNotificationFrame,
  taskProgressFrame,
  taskStartedFrame,
} from "./acp-control-frames.policy.ts";
import { isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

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

test("no Desktop task row frame exposes a process id, even in nested fields", () => {
  for (const [subtype, frame] of ROW_FRAMES) {
    expect(frame.subtype, subtype).toBe(subtype);
    expect(
      keysOf(frame).filter((key) => NAMES_A_PID.test(key)),
      subtype,
    ).toEqual([]);
  }
});

const CARD: ToolCard = { name: "run_command", input: { command: "ls" }, title: "ls", trackedTask: undefined };

test("a call a rule asks about is put to Desktop as that rule's ask, naming the tool the rule matched", () => {
  const frame = canUseToolRequest("q-1", {
    toolUseId: "call-1",
    card: CARD,
    isRuleAsk: true,
    isServerPolicyAskOnly: true,
  });
  expect(recordField(frame, "request")).toEqual(
    wireObject([
      ["subtype", "can_use_tool"],
      ["tool_name", "run_command"],
      ["input", { command: "ls" }],
      ["tool_use_id", "call-1"],
      ["title", "ls"],
      ["display_name", "run_command"],
      ["server_policy_ask_only", false],
      ["ask_only_false_cause", "other"],
      ["decision_reason_type", "rule"],
      [
        "matched_ask_rule",
        wireObject([
          ["source", "flagSettings"],
          ["tool_name", "run_command"],
        ]),
      ],
    ]),
  );
});
