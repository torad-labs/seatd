import { expect, test } from "bun:test";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

function level(session: string, ...ids: string[]): string {
  return JSON.stringify({
    type: "system",
    subtype: "background_tasks_changed",
    ...Object.fromEntries([["session_id", session]]),
    tasks: ids.map((id) =>
      Object.fromEntries([
        ["task_id", id],
        ["description", id],
      ]),
    ),
  });
}

test("a child seat and the program cannot erase each other's tasks, even across a split stdout line", async () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let stdout = "";
  const relay = createStdoutRelay(
    (bytes) => {
      stdout += decoder.decode(bytes);
    },
    { takeLine: () => false },
  );
  const native = level("a", "native");
  const finished =
    '{"type":"system","subtype":"task_notification","task_id":"native","session_id":"a","status":"completed"}';
  async function* frames(): AsyncGenerator<Uint8Array> {
    yield encoder.encode(native.slice(0, 10));
    relay.insertLine(level("a", "seat"));
    await relay.flush();
    yield encoder.encode(`${native.slice(10)}\n${level("a", "native", "second")}\n${finished}\n`);
    relay.insertLine(level("a"));
    yield encoder.encode(`${level("b", "other")}\n${level("a", "previous")}\n`);
    relay.insertLine(level("b", "b-seat"));
  }
  await relay.attach(frames());
  await relay.flush();
  const lines = stdout.trim().split("\n");
  expect(lines[0]).toBe(native);
  expect(lines[3]).toBe(finished);
  expect(
    lines.map((line) => JSON.parse(line).tasks?.map((row: Record<string, string>) => row.task_id)),
  ).toEqual([
    ["native"],
    ["native", "seat"],
    ["native", "second", "seat"],
    undefined,
    ["second"],
    ["other"],
    ["previous"],
    ["other", "b-seat"],
  ]);
});
