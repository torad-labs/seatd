import { expect, test } from "bun:test";
import type { Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { project } from "./_desktop-stdio.adapter.ts";
import { DirectTasks } from "./agy-direct-tasks.service.ts";
import { terminalTask } from "./agy-terminal-task.policy.ts";

const TASK_STEP_3 = 3;
const TASK_STEP_4 = 4;
const TASK_STEP_6 = 6;

const root = "aaaa-bbbb";
test("terminal task, hook launch and late host completion identify one address", () => {
  const events: Observation[] = [];
  const tasks = new DirectTasks((v) => events.push(v));
  for (const index of [TASK_STEP_3, TASK_STEP_4]) {
    const task = `${root}/task-${index}`;
    tasks.launches.set(index, { root, task, category: "command", call: `call${index}` });
    const start = {
      type: "GENERIC",
      status: "RUNNING",
      [wireNames.stepIndex]: index,
      content: `Created At: date\nTool is running as a background task with task id: ${task}\n`,
    };
    const row = required(terminalTask(start, root));
    expect(row.state).toBe("RUNNING");
    expect(terminalTask(start, "bbbb")).toBeUndefined();
    tasks.running(row.index, root);
    tasks.running(row.index, root);
    const content = `<SYSTEM_MESSAGE>\n[Message] timestamp=date sender=${task} priority=high content=Task id "${task}" finished with result:\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\nDuration: 7s\nCommand exited with code 0.\nCommand output:\nCommand exited with code 1.`;
    const done = { type: "SYSTEM_MESSAGE", status: "DONE", content };
    expect(terminalTask(done, "bbbb")).toBeUndefined();
    expect(terminalTask({ ...done, content: content.replace("Duration:", "Log:") }, root)).toBeUndefined();
    const end = required(terminalTask(done, root));
    expect(end.state).toBe("DONE");
    if (index === TASK_STEP_3) {
      tasks.beginStop(task);
      tasks.settleShell(task, true);
    }
    tasks.step(
      {
        [wireNames.stepIndex]: end.index,
        state: end.state,
        [wireNames.stepType]: "tool",
        [wireNames.toolName]: "run_command",
      },
      root,
    );
  }
  expect(project(events).map((row) => row.subtype)).toEqual([
    "task_started",
    "task_notification",
    "task_started",
    "task_notification",
  ]);
  expect(
    events.map((v) => {
      if (v.kind === "taskEnded") {
        return v.outcome;
      }
      return v.kind;
    }),
  ).toEqual(["taskStarted", "stopped", "taskStarted", "completed"]);
});

test("only a complete native spawn result binds a child to its actual tool call", () => {
  const seen: Observation[] = [];
  const tasks = new DirectTasks((x) => seen.push(x));
  const id = "00000000-0000-4000-8000-000000000021";
  const result = {
    type: "GENERIC",
    status: "DONE",
    source: "MODEL",
    [wireNames.stepIndex]: 6,
    content: `Created the following subagent:\n{"conversationId":"${id}"}`,
  };
  tasks.launches.set(TASK_STEP_6, { category: "agent", root, call: "parent-tool", task: `${root}/task-6` });
  tasks.childResult("other", result);
  tasks.childResult(root, { ...result, [wireNames.truncatedFields]: ["content"] });
  tasks.childResult(root, { ...result, source: "USER_EXPLICIT" });
  tasks.childResult(root, { ...result, content: `Command output:\n${result.content}` });
  tasks.childResult(root, { ...result, [wireNames.stepIndex]: 5 });
  expect(seen).toHaveLength(0);
  tasks.childResult(root, result);
  tasks.childResult(root, result);
  expect(seen).toMatchObject([{ kind: "taskStarted", id, task: id, call: "parent-tool", category: "agent" }]);
  expect(project(seen)).toMatchObject([
    { subtype: "task_started", [wireNames.taskId]: id, [wireNames.nativeToolUseId]: "parent-tool" },
  ]);
  expect(tasks.children.get(id)?.root).toBe(root);
});

test("an owner completion during a stop request is reported immediately and cannot be relabelled", () => {
  const seen: Observation[] = [];
  const tasks = new DirectTasks((event) => seen.push(event));
  const task = `${root}/task-1`;
  const sibling = `${root}/task-2`;
  for (const [i, address] of [task, sibling].entries()) {
    tasks.launches.set(i + 1, { root, category: "command", task: address, call: `call-${i}` });
    tasks.running(i + 1, root);
  }
  expect(tasks.beginStop(task, "click")).toBe(true);
  expect(tasks.beginStop(task, "also")).toBe(false);
  expect([...required(tasks.stopping.get(task))]).toEqual(["click", "also"]);
  tasks.step(
    {
      state: "DONE",
      [wireNames.stepIndex]: 1,
      [wireNames.stepType]: "tool",
      [wireNames.toolName]: "run_command",
    },
    root,
  );
  expect(seen.at(-1)).toMatchObject({ kind: "taskEnded", id: task, outcome: "completed" });
  expect(seen.filter((e) => e.kind === "unavailable")).toEqual([
    { kind: "unavailable", id: "click", reason: "uncertain" },
    { kind: "unavailable", id: "also", reason: "uncertain" },
  ]);
  expect(tasks.stopping.has(task)).toBe(false);
  tasks.settleShell(task, true);
  expect(seen.filter((e) => e.kind === "taskEnded")).toHaveLength(1);
  expect([...tasks.shell.keys()]).toEqual([sibling]);
  expect(project(seen).filter((row) => row.subtype === "task_notification")).toMatchObject([
    { [wireNames.taskId]: task, status: "completed" },
  ]);
  expect(tasks.stopping.size).toBe(0);
  tasks.close();
});
