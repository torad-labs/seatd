import { expect, test } from "bun:test";
import { backgroundTaskFromText, parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

test("the command keeps all its lines but not the optional log footer, however agy spaces and ends them", () => {
  const layouts = [
    { separator: "\n", footer: "\nTask logs are available at: task-multiline.log" },
    { separator: "\r\n", footer: "\r\nTask logs are available at: task-multiline.log" },
    { separator: "\n", footer: "\r\nTask logs are available at: task-multiline.log" },
    { separator: "\n", footer: "" },
  ];
  for (const { separator, footer } of layouts) {
    const command = "sleep 592\nprintf 'done\\n'";
    const content = [
      "Tool is running as a background task with task id: sess/task-multiline",
      `Task Description: ${command}${footer}`,
    ].join(separator);
    const record = JSON.stringify({ type: "GENERIC", source: "MODEL", status: "RUNNING", content });
    const label = JSON.stringify({ separator, footer });
    expect(backgroundTaskFromText(content), label).toEqual({
      taskId: "sess/task-multiline",
      description: command,
    });
    expect(parseWakeupStepsFromChunk(record), label).toMatchObject([
      { kind: "tool_result", backgroundTaskId: "sess/task-multiline", backgroundDescription: command },
    ]);
  }
  for (const spaced of ["\nTask Description:", "\n\n  Task Description:\t", " \r\nTask Description: "]) {
    const content = `Tool is running as a background task with task id: sess/task-9${spaced}sleep 600`;
    expect(backgroundTaskFromText(content), JSON.stringify(spaced)).toEqual({
      taskId: "sess/task-9",
      description: "sleep 600",
    });
  }
});
