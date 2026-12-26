import { expect, test } from "bun:test";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { createBackgroundingAgy, createFakeWakeupPort } from "./_acp-backgrounding-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  taskRowId,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { TaskPrinted } from "./acp-context.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * What a background command printed, as Desktop polls for it while the row runs and once more after its end: the end
 * of what `agy` logged of the task.
 */

const TASK = "agy-sess-1/task-1235";
/** More than the end of it Desktop is given. */
const PRINTED_IN_ALL = 9000;
const PRINTED_MIDWAY = 17;

function printed(output: string, bytes: number): JsonRecord {
  return wireObject([
    ["output", output],
    ["total_bytes", bytes],
  ]);
}

test("a background command's output is what agy logged of it, after its end too; one not logged yet reads as empty, and one never shown is unknown", async () => {
  const logs = new Map<string, TaskPrinted>();
  const wakeup = createFakeWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createBackgroundingAgy(),
    wakeupWatch: wakeup.port,
  });
  const deps = {
    ...harness.deps,
    readAgyTaskLog: (task: string): Promise<TaskPrinted | undefined> => Promise.resolve(logs.get(task)),
  };
  const stdin = createLineStream();
  const running = runAgyDesktop(deps, stdin.iterable);
  const outputOf = async (id: string, taskId: string | undefined): Promise<JsonRecord | undefined> => {
    const request = wireObject([
      ["subtype", "get_task_output"],
      ["task_id", taskId],
    ]);
    stdin.push(controlLine(id, request));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the answer to ${id}`);
    return recordField(findControlReply(harness.emitted, id), "response");
  };
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Push it" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result") && !wakeup.isPaused());
  const row = taskRowId(harness.emitted, TASK);

  const unlogged = await outputOf("unlogged", row);
  logs.set(TASK, { tail: "Counting objects\n", bytes: PRINTED_MIDWAY });
  const midway = await outputOf("midway", row);
  wakeup.emit({
    kind: "wakeup_message",
    sender: TASK,
    taskId: TASK,
    status: "completed",
    summary: "Command exited with code 0.",
  });
  await waitUntil(
    () => harness.emitted.some((line) => line.subtype === "task_notification" && line.task_id === row),
    "the row's end",
  );
  logs.set(TASK, { tail: "Everything up-to-date\n", bytes: PRINTED_IN_ALL });
  const late = await outputOf("late", row);
  const unknown = await outputOf("unknown", "task-of-nobody");
  const unnamed = await outputOf("unnamed", undefined);
  stdin.end();
  await running;

  expect(unlogged?.response).toEqual(printed("", 0));
  expect(midway?.response).toEqual(printed("Counting objects\n", PRINTED_MIDWAY));
  expect(late?.response).toEqual(printed("Everything up-to-date\n", PRINTED_IN_ALL));
  expect(unknown).toMatchObject({
    error: "get_task_output: no shell or Monitor task with that task_id in this session",
  });
  expect(unnamed).toMatchObject({ error: "get_task_output: task_id must be a string" });
});
