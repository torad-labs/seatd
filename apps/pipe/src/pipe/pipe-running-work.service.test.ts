import { expect, test } from "bun:test";
import { createRunningWork } from "./pipe-running-work.service.ts";

/* What the person is told a program still runs: each task in its own words, and none of a program already replaced. */

const LONG = 200;
const SHOWN = 120;

function listed(...tasks: readonly (readonly [id: string, type: string, words?: string])[]): string {
  return JSON.stringify(
    Object.fromEntries<unknown>([
      ["type", "system"],
      ["subtype", "background_tasks_changed"],
      [
        "tasks",
        tasks.map(([id, type, description]) =>
          Object.fromEntries([
            ["task_id", id],
            ["task_type", type],
            ["description", description],
          ]),
        ),
      ],
    ]),
  );
}

test("each running command and subagent is named in its own words, on one line and cut when long", () => {
  const work = createRunningWork();
  const long = "x".repeat(LONG);
  work.note(
    listed(
      ["a", "local_bash", "bun run\n  dev"],
      ["b", "local_agent", "Review it"],
      ["c", "local_bash"],
      ["d", "local_agent"],
      ["e", "local_bash", long],
    ),
  );
  expect([...work.now()]).toEqual([
    ["a", "bun run dev"],
    ["b", "a subagent (Review it)"],
    ["c", "a background command"],
    ["d", "a subagent"],
    ["e", `${"x".repeat(SHOWN)}…`],
  ]);
  work.note('{"type":"system","subtype":"task_notification","task_id":"a","status":"completed"}');
  expect(work.now().has("a")).toBe(false);
});

test("what a replaced program still lists while its output drains is not its replacement's work", () => {
  const work = createRunningWork();
  work.note(listed(["a", "local_bash", "bun run dev"]));
  work.end();
  work.note(listed(["a", "local_bash", "bun run dev"]));
  expect(work.now().size).toBe(0);
  work.restart();
  work.note(listed(["b", "local_bash", "bun test"]));
  expect([...work.now().values()]).toEqual(["bun test"]);
});
