import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeSubagentWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { CommandStop, CommandStopTarget } from "./acp-session-deps.types.ts";

/*
 * Desktop's `stop_task` of a command `agy` runs, as a native session does it: the command's process is stopped, the
 * tool call keeps the result `agy` reports, and the task ends as stopped. The process table is the fake at the edge.
 */

function commandRun(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: "bash-1",
    name: "run_command",
    title: "Run tests",
    kind: "execute",
    rawInput: wireObject([["CommandLine", "bun test"]]),
  });
}

function commandEnd(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: "bash-1",
    status: "failed",
    content: [{ type: "content", content: { type: "text", text: "Terminated" } }],
  });
}

/** `agy` answers the call as it does a command it left running in the background, under a task of its own. */
function commandBackgrounded(): JsonRecord {
  const text = "Tool is running as a background task with task id: sess/task-7\nTask Description: bun test";
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: "bash-1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text } }],
  });
}

async function stopScenario(
  outcome: CommandStop,
  task: { readonly id: string; readonly isBackgrounded: boolean } = { id: "bash-1", isBackgrounded: false },
): Promise<{
  readonly harness: SessionHarness;
  readonly stopped: readonly string[];
  readonly targets: readonly CommandStopTarget[];
}> {
  const gate = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(commandRun());
      if (task.isBackgrounded) {
        self.emit(commandBackgrounded());
      }
      return await gate.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stopped: string[] = [];
  const targets: CommandStopTarget[] = [];
  const stopCommand = (target: CommandStopTarget): Promise<CommandStop> => {
    targets.push(target);
    stopped.push(target.command ?? "");
    return Promise.resolve(outcome);
  };
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, stopCommand }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run tests" } });
  await waitUntil(() =>
    harness.emitted.some((line) => line.subtype === "task_started" && line.task_id === task.id),
  );
  stdin.push(
    controlLine(
      "stop-1",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", task.id],
      ]),
    ),
  );
  stdin.push(
    controlLine(
      "stop-2",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "nothing-here"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-2") !== undefined);
  if (!task.isBackgrounded) {
    agy.emit(commandEnd());
  }
  await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_notification"));
  gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  return { harness, stopped, targets };
}

function notificationsOf(emitted: readonly JsonRecord[]): readonly unknown[] {
  return emitted.filter((line) => line.subtype === "task_notification").map((line) => line.status);
}

test("stopping a running command stops its process, keeps agy's result on the call, and ends the task stopped", async () => {
  const { harness, stopped } = await stopScenario("stopped");
  expect(stopped).toEqual(["bun test"]);
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({ response: { subtype: "success" } });
  expect(JSON.stringify(harness.emitted.filter((line) => line.type === "user"))).toContain("Terminated");
  expect(notificationsOf(harness.emitted)).toEqual(["stopped"]);
  expect(findControlReply(harness.emitted, "stop-2")).toMatchObject({
    response: { subtype: "error", error: "stop_task: no running task nothing-here" },
  });
});

test("a stop names the task whose launch it is to find: the run_command call while it is in the foreground", async () => {
  const { targets } = await stopScenario("stopped");
  expect(targets).toEqual([{ taskId: "bash-1", command: "bun test" }]);
});

test("a command agy moved to the background is stopped as the task agy made of it, and ends stopped", async () => {
  const { harness, targets } = await stopScenario("stopped", { id: "sess/task-7", isBackgrounded: true });
  expect(targets).toEqual([{ taskId: "sess/task-7", command: "bun test" }]);
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({ response: { subtype: "success" } });
  const ended = harness.emitted.filter(
    (line) => line.subtype === "task_notification" && line.task_id === "sess/task-7",
  );
  expect(ended.map((line) => line.status)).toEqual(["stopped"]);
});

test("a command whose process is already gone is answered as not stopped, and ends as agy reports it", async () => {
  const { harness } = await stopScenario("none");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: { subtype: "error", error: "stop_task: the command is no longer running" },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});

test("when two running commands match, neither is signalled and the stop says why", async () => {
  const { harness } = await stopScenario("ambiguous");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: {
      subtype: "error",
      error: "stop_task: two running commands match this one, so neither was stopped",
    },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});

const SUB_CONVERSATION = "11111111-1111-4111-8111-111111111111";

function subagentSpawn(): readonly JsonRecord[] {
  return [
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "sub-early",
      name: "invoke_subagent",
      title: "Reviewer",
      kind: "other",
      rawInput: wireObject([
        ["Prompt", "Early spawn"],
        ["Role", "Reviewer"],
        ["TypeName", "research"],
      ]),
    }),
    // `agy` answers the spawn before it names the conversation the subagent runs in.
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-early",
      status: "completed",
      content: [],
    }),
  ];
}

function stoppedTasks(emitted: readonly JsonRecord[], taskId: string): readonly unknown[] {
  return emitted
    .filter((line) => line.subtype === "task_notification" && line.task_id === taskId)
    .map((line) => line.status);
}

test("a subagent stopped before its conversation is known is cancelled the moment it is, and ends stopped", async () => {
  const gate = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      for (const update of subagentSpawn()) {
        self.emit(update);
      }
      return await gate.promise;
    }
    return { kind: "result", result: {} };
  });
  const subWatch = createFakeSubagentWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    subagentWatch: subWatch.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Spawn it" } });
  await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_started"));
  stdin.push(
    controlLine(
      "stop-early",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "sub-early"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-early") !== undefined);
  const cancelsOf = (): readonly unknown[] =>
    agy.calls.filter((call) => call.method === "session/cancel").map((call) => call.params.sessionId);

  expect(findControlReply(harness.emitted, "stop-early")).toMatchObject({ response: { subtype: "success" } });
  expect(cancelsOf()).toEqual([]);
  expect(stoppedTasks(harness.emitted, "sub-early")).toEqual([]);

  subWatch.discover("sub-early", SUB_CONVERSATION);
  expect(cancelsOf()).toEqual([SUB_CONVERSATION]);
  expect(stoppedTasks(harness.emitted, "sub-early")).toEqual(["stopped"]);

  gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
});
