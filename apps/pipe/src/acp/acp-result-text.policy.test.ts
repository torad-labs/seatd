import { expect, test } from "bun:test";
import { resultTextOf } from "./acp-result-text.policy.ts";

/* Each text is as agy 1.6.3 recorded it, with the ids shortened. */

const TIMES = "Created At: 2026-12-23T03:01:21-06:00\nCompleted At: 2026-12-23T03:01:23-06:00\n";
const CHANGED =
  "A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\n";
const LOGS = "Task logs are available at: file:///home/u/tasks/task-3.log";

test("a call's answer is shown without what agy wrote around it for its model", () => {
  expect(resultTextOf(`${TIMES}${CHANGED}Command exited with code 0.\n\nCommand output:\nhi\r\n`)).toBe(
    "Command exited with code 0.\n\nCommand output:\nhi\r\n",
  );
  expect(resultTextOf(`${TIMES}  indented\n${TIMES}`)).toBe(`  indented\n${TIMES}`);
  expect(resultTextOf("no times")).toBe("no times");
});

test("a command left running is shown with its task and its log, and with nothing its model is told to do", () => {
  const task = "Tool is running as a background task with task id: c-1/task-3\nTask Description: ";
  const next =
    "YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS: A) either proceed to other relevant work\n DO NOTHING ELSE.";
  const recorded = `Created At: 2026-12-23T02:54:49-06:00\n${task}# seatd-launch 5668faaf 01a2a21c\nsleep 45\n${LOGS}\n${next}`;
  expect(resultTextOf(recorded, true)).toBe(`${task}sleep 45\n${LOGS}`);
});
