import { expect, test } from "bun:test";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";
import { isOneShotTimer, type WakeupReport, wakeupReportOf } from "./acp-wakeup-message.policy.ts";

/*
 * What one `[Message]` of `agy`'s reports, and of which name: a task's end is its own banner sent by itself, any other
 * word of a task's is progress, a conversation's message is its report, and a message whose names bind it to no one
 * reports nothing. Wording the bridge does not know is never an end.
 */

/** One `[Message]` line of `agy`'s, and what it reports of which name. */
const REPORTS: readonly (readonly [line: string, report: WakeupReport])[] = [
  [
    '[Message] sender=s/task-1 content=Task id "s/task-1" finished with result:\nCommand exited with code 0.',
    { kind: "exit", name: "s/task-1", outcome: "completed" },
  ],
  [
    '[Message] sender=s/task-1 content=Task id "s/task-1" finished with result:\nCommand exited with code 2.',
    { kind: "exit", name: "s/task-1", outcome: "failed" },
  ],
  [
    '[Message] sender=s/task-1 content=Task id "s/task-1" failed.',
    { kind: "exit", name: "s/task-1", outcome: "failed" },
  ],
  [
    '[Message] sender=s/task-1 content=Task id "s/task-1" was cancelled with result:\nTool execution was canceled',
    { kind: "exit", name: "s/task-1", outcome: "stopped" },
  ],
  [
    '[Message] content=Task id "s/task-1" finished.',
    { kind: "exit", name: "s/task-1", outcome: "completed" },
  ],
  [
    "[Message] sender=s/task-1 content=Background command is still running after 60s: make",
    { kind: "progress", name: "s/task-1" },
  ],
  [
    "[Message] sender=s/task-1 content=Task s/task-1 has completed successfully",
    { kind: "progress", name: "s/task-1" },
  ],
  ["[Message] sender=s/task-1 status=FAILED content=Out of memory", { kind: "progress", name: "s/task-1" }],
  // A banner another sender quotes is that sender's own message: a task's note, or a conversation's report.
  ['[Message] sender=s/task-2 content=Task id "s/task-1" finished.', { kind: "progress", name: "s/task-2" }],
  [
    '[Message] sender=11111111-1111-4111-8111-111111111111 content=Task id "s/task-1" was canceled.',
    { kind: "report", name: "11111111-1111-4111-8111-111111111111", outcome: "completed" },
  ],
  [
    "[Message] sender=11111111-1111-4111-8111-111111111111 status=FAILED content=Timed out",
    { kind: "report", name: "11111111-1111-4111-8111-111111111111", outcome: "failed" },
  ],
  ["[Message] content=Nothing says who sent this", { kind: "unrecognized" }],
];

for (const [line, report] of REPORTS) {
  test(`reads ${JSON.stringify(line)} as ${JSON.stringify(report)}`, () => {
    const [step] = parseWakeupStepsFromChunk(JSON.stringify({ type: "SYSTEM_MESSAGE", content: line }));
    if (step?.kind !== "wakeup_message") {
      throw new Error("Expected a wakeup message");
    }
    expect(wakeupReportOf(step)).toEqual(report);
  });
}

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
