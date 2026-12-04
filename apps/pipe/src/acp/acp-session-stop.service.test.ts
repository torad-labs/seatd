import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { CommandStop, CommandStopResult, CommandStopTarget } from "./acp-session-deps.types.ts";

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
  readonly targets: readonly CommandStopTarget[];
  readonly forgotten: readonly string[];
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
  const targets: CommandStopTarget[] = [];
  const forgotten: string[] = [];
  const forgetLaunch = (callId: string): void => {
    forgotten.push(callId);
  };
  const stopCommand = (target: CommandStopTarget): Promise<CommandStopResult> => {
    targets.push(target);
    return Promise.resolve({ outcome });
  };
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, stopCommand, forgetLaunch }, stdin.iterable);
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
  return { harness, targets, forgotten };
}

function notificationsOf(emitted: readonly JsonRecord[]): readonly unknown[] {
  return emitted.filter((line) => line.subtype === "task_notification").map((line) => line.status);
}

test("stopping a running command stops its process, keeps agy's result on the call, and ends the task stopped", async () => {
  const { harness, targets } = await stopScenario("stopped");
  expect(targets.map((target) => target.command)).toEqual(["bun test"]);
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

test("a call that has ended has its launch announcement forgotten, so one that never launched misleads no later call", async () => {
  expect((await stopScenario("none")).forgotten).toEqual(["bash-1"]);
});

function twinRun(toolCallId: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId,
    name: "run_command",
    title: "Serve",
    kind: "execute",
    rawInput: wireObject([["CommandLine", "bun serve"]]),
  });
}

function twinEnd(toolCallId: string, status: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status,
    content: [{ type: "content", content: { type: "text", text: status } }],
  });
}

/** `agy` running the same command in each of `twins`' calls, its turn open until `turnEnd`. */
function twinsAgy(twins: readonly string[], turnEnd: Promise<AcpAnswer>): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      for (const twin of twins) {
        self.emit(twinRun(twin));
      }
      return await turnEnd;
    }
    return { kind: "result", result: {} };
  });
}

const TWIN_BACKGROUNDED: WakeupTranscriptStep = {
  kind: "tool_result",
  stepIndex: 4,
  status: "RUNNING",
  content: "Tool is running as a background task with task id: sess/task-4\nTask Description: bun serve",
  backgroundTaskId: "sess/task-4",
  backgroundDescription: "bun serve",
};

test("a stop of the task agy made of a call ends that call stopped too, and never a twin running the same command", async () => {
  const gate = Promise.withResolvers<AcpAnswer>();
  const twins = ["twin-1", "twin-2", "twin-3"];
  const agy = twinsAgy(twins, gate.promise);
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: transcript.port,
  });
  // The launch witness found the process twin-3's call launched, and says every name that launch is known by.
  const stopCommand = (): Promise<CommandStopResult> =>
    Promise.resolve({ outcome: "stopped", knownAs: ["twin-3", "sess-task-4"] });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, stopCommand }, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Serve three times" } });
  const started = (): number => harness.emitted.filter((line) => line.subtype === "task_started").length;
  await waitUntil(() => started() === twins.length);
  // agy's transcript says one of the three went to the background; its words alone cannot say which call it was.
  transcript.emit(TWIN_BACKGROUNDED);
  await waitUntil(() => started() === twins.length + 1);
  stdin.push(
    controlLine(
      "stop-twin",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", "sess/task-4"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-twin") !== undefined);
  agy.emit(twinEnd("twin-3", "failed"));
  agy.emit(twinEnd("twin-2", "completed"));
  const endOf = (taskId: string): unknown =>
    harness.emitted.find((line) => line.subtype === "task_notification" && line.task_id === taskId)?.status;
  await waitUntil(() => endOf("twin-2") !== undefined && endOf("twin-3") !== undefined);
  gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "stop-twin")).toMatchObject({ response: { subtype: "success" } });
  expect(endOf("sess/task-4")).toBe("stopped");
  expect(endOf("twin-3")).toBe("stopped");
  expect(endOf("twin-2")).toBe("completed");
});

test("a command whose process is already gone is answered as not stopped, and ends as agy reports it", async () => {
  const { harness } = await stopScenario("none");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: { subtype: "error", error: "stop_task: the command is no longer running" },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});

test("a command whose process cannot be identified is answered as such, never as ended", async () => {
  const { harness } = await stopScenario("unidentified");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: {
      subtype: "error",
      error: "stop_task: this command's process could not be identified, so nothing was stopped",
    },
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
