import { expect, test } from "bun:test";
import { backgroundTaskFromText, parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

test.each([
  { separator: "\n", footer: "\nTask logs are available at: task-multiline.log" },
  { separator: "\r\n", footer: "\r\nTask logs are available at: task-multiline.log" },
  { separator: "\n", footer: "\r\nTask logs are available at: task-multiline.log" },
  { separator: "\n", footer: "" },
])("keeps a background command whole for Stop Task (%j)", ({ separator, footer }) => {
  const command = "sleep 592\nprintf 'done\\n'";
  const content = [
    "Tool is running as a background task with task id: sess/task-multiline",
    `Task Description: ${command}${footer}`,
  ].join(separator);
  const record = JSON.stringify({ type: "GENERIC", source: "MODEL", status: "RUNNING", content });

  expect(backgroundTaskFromText(content)).toEqual({ taskId: "sess/task-multiline", description: command });
  expect(parseWakeupStepsFromChunk(record)).toMatchObject([
    { kind: "tool_result", backgroundTaskId: "sess/task-multiline", backgroundDescription: command },
  ]);
});

test("a footerless command keeps its final newline", () => {
  const command = "cat <<EOF\nok\nEOF\n";
  const content = `Tool is running as a background task with task id: sess/task-raw\nTask Description: ${command}`;
  expect(backgroundTaskFromText(content)?.description).toBe(command);
});

test.each([
  "Tool is running as a background task with task id: sess/task-9\nTask Description:sleep 600",
  "Tool is running as a background task with task id: sess/task-9\n\n  Task Description:\tsleep 600",
  "Tool is running as a background task with task id: sess/task-9 \r\nTask Description: sleep 600",
])("the command is read however agy spaces the label that names it (%j)", (content) => {
  expect(backgroundTaskFromText(content)).toEqual({ taskId: "sess/task-9", description: "sleep 600" });
});

test("a command that begins with blanks keeps them, so it still reads as the argv agy ran", () => {
  const content =
    "Tool is running as a background task with task id: sess/task-9\nTask Description:   sleep 9";
  expect(backgroundTaskFromText(content)?.description).toBe("  sleep 9");
});
