import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import {
  type CodexEventsWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";

/*
 * What Desktop is shown of a command's output (`get_task_output`): what Codex has sent of it so far while it runs, in
 * its turn and after it, and the end of it once it is over.
 */

const COMMAND = { id: "cmd-1", type: "commandExecution", command: "bun test", processId: "4242" };

const KEPT_BYTES = 8192;

let asked = 0;

async function outputOf(world: CodexEventsWorld, task: string | undefined): Promise<JsonRecord | undefined> {
  asked += 1;
  const id = `output-${asked}`;
  const request = wireObject([
    ["subtype", "get_task_output"],
    ["task_id", task],
  ]);
  world.stdin.push(controlLine(id, request));
  await waitUntil(() => findControlReply(world.emitted, id) !== undefined, "output answered");
  return recordField(findControlReply(world.emitted, id), "response");
}

/** All of the output, or its end when `printed` was more. */
function answered(task: string, output: string, printed = output): JsonRecord {
  const totalBytes = new TextEncoder().encode(printed).length;
  return {
    subtype: "success",
    response: wireObject([
      ["task_id", task],
      ["output", output],
      ["truncated", printed !== output],
      ["total_bytes", totalBytes],
    ]),
  };
}

test("a command's output can be read as it is printed, after its turn, and once it is over", async () => {
  const server = createFakeCodex((method) => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    return { kind: "result", result: { turn: { id: "turn-1" } } };
  });
  const world = await openCodexWorld([server]);
  const print = (delta: string): void =>
    notifyFrom(server, "item/commandExecution/outputDelta", { turnId: "turn-1", itemId: "cmd-1", delta });
  world.stdin.push(userLine("u-1", "Run the tests"));
  await waitUntil(() => server.hasStarted("turn-1"), "turn started");
  notifyFrom(server, "item/started", { item: { ...COMMAND, status: "inProgress" } });
  await waitUntil(() => world.emitted.some((line) => line.subtype === "task_started"), "the row shown");
  expect(await outputOf(world, "cmd-1")).toMatchObject(answered("cmd-1", ""));

  print("one\n");
  print("two\n");
  await Bun.sleep(0);
  expect(await outputOf(world, "cmd-1")).toMatchObject(answered("cmd-1", "one\ntwo\n"));

  // A byte order mark is part of what was printed, as it is printed and once the command is over.
  const csv = { id: "cmd-2", type: "commandExecution", command: "cat export.csv" };
  const marked = "\uFEFFa,b\n";
  notifyFrom(server, "item/started", { item: { ...csv, status: "inProgress" } });
  notifyFrom(server, "item/commandExecution/outputDelta", {
    turnId: "turn-1",
    itemId: "cmd-2",
    delta: marked,
  });
  await Bun.sleep(0);
  expect(await outputOf(world, "cmd-2")).toMatchObject(answered("cmd-2", marked));
  notifyFrom(server, "item/completed", { item: { ...csv, status: "completed", aggregatedOutput: marked } });
  await Bun.sleep(0);
  expect(await outputOf(world, "cmd-2")).toMatchObject(answered("cmd-2", marked));

  notifyFrom(server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(world).length === 1, "turn over");
  const task = "thread-1/task-4242";
  print("three\n");
  await Bun.sleep(0);
  expect(await outputOf(world, task)).toMatchObject(answered(task, "one\ntwo\nthree\n"));

  // Only the last 8 KiB is kept, and never from inside a character.
  const long = `${"é".repeat(KEPT_BYTES)}z`;
  const over = { item: { ...COMMAND, status: "completed", aggregatedOutput: long } };
  notifyFrom(server, "item/completed", over);
  await waitUntil(() => world.emitted.some((line) => line.subtype === "task_notification"), "task over");
  expect(await outputOf(world, task)).toMatchObject(
    answered(task, `${"é".repeat(KEPT_BYTES / 2 - 1)}z`, long),
  );

  expect(await outputOf(world, "gone")).toMatchObject({
    subtype: "error",
    error: "get_task_output: no shell or Monitor task with that task_id in this session",
  });
  expect(await outputOf(world, undefined)).toMatchObject({
    subtype: "error",
    error: "get_task_output: task_id must be a string",
  });
  world.stdin.end();
  await world.running;
});
