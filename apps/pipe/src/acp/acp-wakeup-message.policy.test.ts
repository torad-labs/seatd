import { expect, test } from "bun:test";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";
import { isOneShotTimer, type WakeupReport, wakeupReportOf } from "./acp-wakeup-message.policy.ts";

/*
 * What one `[Message]` of `agy`'s reports, and of which name: a task's end is its own banner sent by itself, any other
 * word of a task's is progress, a conversation's message is its report, and a message whose names bind it to no one
 * reports nothing. Wording the bridge does not know is never an end.
 */

/** A subagent that ended with no message of its own. */
const SILENT = "865e8c5e-0fb4-4da6-80f8-f1f6b772142d";

function reportOf(line: string): WakeupReport {
  const [step] = parseWakeupStepsFromChunk(JSON.stringify({ type: "SYSTEM_MESSAGE", content: line }));
  if (step?.kind !== "wakeup_message") {
    throw new Error(`Expected a wakeup message: ${line}`);
  }
  return wakeupReportOf(step);
}

test("only a task's own banner reports its exit; quoted banners and status words depend on the sender", () => {
  const task = "s/task-1";
  const conversation = "11111111-1111-4111-8111-111111111111";
  const exits = [
    ["finished with result:\nCommand exited with code 0.", "completed"],
    ["finished with result:\nCommand exited with code 2.", "failed"],
    ["failed.", "failed"],
    ["was cancelled with result:\nTool execution was canceled", "stopped"],
  ] as const;

  const banner = `content=Task id "${task}" finished.`;
  const progress: WakeupReport = { kind: "progress", name: task };
  const cases: readonly [string, WakeupReport][] = [
    ...exits.map(([text, outcome]): [string, WakeupReport] => [
      `sender=${task} content=Task id "${task}" ${text}`,
      { kind: "exit", name: task, outcome },
    ]),
    [banner, { kind: "exit", name: task, outcome: "completed" }],
    [`sender=s/task-2 ${banner}`, { kind: "progress", name: "s/task-2" }],
    [`sender=${task} content=Background command is still running after 60s: make`, progress],
    [`sender=${task} content=Task s/task-1 has completed successfully`, progress],
    [`sender=${task} status=FAILED content=Out of memory`, progress],
    [
      `sender=${conversation} content=Task id "s/task-1" was canceled.`,
      { kind: "report", name: conversation, outcome: "completed" },
    ],
    [
      `sender=${conversation} status=FAILED content=Timed out`,
      { kind: "report", name: conversation, outcome: "failed" },
    ],
    [
      `timestamp=2026-12-23T09:13:34Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Subagent ${SILENT} has gone idle. This was the subagent's most recent response: The build failed: 2 errors.`,
      { kind: "report", name: SILENT, outcome: "completed" },
    ],
    // The same words from anyone but `agy` itself are the sender's own.
    [
      `sender=${conversation} content=Subagent ${SILENT} has gone idle.`,
      { kind: "report", name: conversation, outcome: "completed" },
    ],
    ["content=Nothing says who sent this", { kind: "unrecognized" }],
  ];
  for (const [message, expected] of cases) {
    expect(reportOf(`[Message] ${message}`), message).toEqual(expected);
  }
});

test("a silent subagent's row is told what it said last, without the tags agy wraps a message in", () => {
  const content = [
    "<SYSTEM_MESSAGE>",
    `[Message] sender=system content=Subagent ${SILENT} has gone idle. This was the subagent's most recent response: Done.`,
    "</SYSTEM_MESSAGE>",
  ].join("\n");
  const [step] = parseWakeupStepsFromChunk(JSON.stringify({ type: "SYSTEM_MESSAGE", content }));
  expect(step).toMatchObject({ sender: SILENT, summary: "Done." });
});

test("a step that claims an end its names do not carry ends nothing", () => {
  const claimed = { kind: "wakeup_message", status: "completed", summary: "done" } as const;
  // A task has not ended without its banner, and a banner sent by another names no one's end.
  expect(wakeupReportOf({ ...claimed, sender: "s/task-1", taskId: undefined })).toEqual({
    kind: "unrecognized",
  });
  expect(wakeupReportOf({ ...claimed, sender: "s/task-2", taskId: "s/task-1" })).toEqual({
    kind: "unrecognized",
  });
  expect(wakeupReportOf({ ...claimed, sender: undefined, taskId: undefined })).toEqual({
    kind: "unrecognized",
  });
});

test("a task is a one-shot timer by the description agy gives it as it begins, and by nothing less", () => {
  expect(isOneShotTimer("Timer: 4m, Prompt: Check Step 0")).toBe(true);
  expect(isOneShotTimer("Timer: 1h 30m, Prompt: Check, then report")).toBe(true);
  // A recurring schedule fires again and again: none of its messages is its end.
  expect(isOneShotTimer("Cron: 25 * * * *, Prompt: Check progress")).toBe(false);
  expect(isOneShotTimer("sleep 240 && echo Timer: 4m, Prompt: done")).toBe(false);
  expect(isOneShotTimer("Timer: 4m")).toBe(false);
  expect(isOneShotTimer(undefined)).toBe(false);
});
