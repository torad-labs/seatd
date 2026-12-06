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
  taskRowId,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type {
  CommandStop,
  CommandStopResult,
  CommandStopTarget,
  ConnectionLaunches,
} from "./acp-session-deps.types.ts";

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

/** The connection's witness, as the process table at the edge: it records what it is asked and answers `outcome`. */
function recordingLaunches(outcome: CommandStop): {
  readonly launches: ConnectionLaunches;
  readonly targets: CommandStopTarget[];
} {
  const targets: CommandStopTarget[] = [];
  const launches: ConnectionLaunches = {
    stopCommand: (target: CommandStopTarget): Promise<CommandStopResult> => {
      targets.push(target);
      return Promise.resolve({ outcome });
    },
  };
  return { launches, targets };
}

async function stopScenario(
  outcome: CommandStop,
  task: { readonly id: string; readonly isBackgrounded: boolean } = { id: "bash-1", isBackgrounded: false },
): Promise<{
  readonly harness: SessionHarness;
  readonly targets: readonly CommandStopTarget[];
}> {
  const gate = Promise.withResolvers<AcpAnswer>();
  const { launches, targets } = recordingLaunches(outcome);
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
  }, launches);
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run tests" } });
  await waitUntil(() =>
    harness.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === task.id),
  );
  stdin.push(
    controlLine(
      "stop-1",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", taskRowId(harness.emitted, task.id)],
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
  return { harness, targets };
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
    (line) => line.subtype === "task_notification" && line.tool_use_id === "sess/task-7",
  );
  expect(ended.map((line) => line.status)).toEqual(["stopped"]);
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
function twinsAgy(
  twins: readonly string[],
  turnEnd: Promise<AcpAnswer>,
  launches: ConnectionLaunches,
): FakeAgy {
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
  }, launches);
}

const TWIN_BACKGROUNDED: WakeupTranscriptStep = {
  kind: "tool_result",
  stepIndex: 4,
  status: "RUNNING",
  content: "Tool is running as a background task with task id: sess/task-4\nTask Description: bun serve",
  backgroundTaskId: "sess/task-4",
  backgroundDescription: "bun serve",
};

test.each([
  { label: "with an explicit call alias", aliases: ["twin-3", "sess/task-4"], expected: "stopped" },
  { label: "without an alias even for the last matching call", aliases: undefined, expected: "failed" },
])("a background stop updates the drawer by identity: $label", async ({ aliases, expected }) => {
  const gate = Promise.withResolvers<AcpAnswer>();
  const twins = ["twin-1", "twin-2", "twin-3"];
  // The invocation owner can confirm a stop without knowing any other drawer names.
  const launches: ConnectionLaunches = {
    stopCommand: (): Promise<CommandStopResult> => Promise.resolve({ outcome: "stopped", knownAs: aliases }),
  };
  const agy = twinsAgy(twins, gate.promise, launches);
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: transcript.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Serve three times" } });
  const started = (): number => harness.emitted.filter((line) => line.subtype === "task_started").length;
  await waitUntil(() => started() === twins.length);
  // agy's transcript says one of the three went to the background; its words alone cannot say which call it was.
  transcript.emit(TWIN_BACKGROUNDED);
  await waitUntil(() => started() === twins.length + 1);
  if (aliases === undefined) {
    agy.emit(twinEnd("twin-1", "completed"));
    agy.emit(twinEnd("twin-2", "completed"));
    await waitUntil(() =>
      harness.emitted.some((line) => line.subtype === "task_notification" && line.tool_use_id === "twin-2"),
    );
  }
  stdin.push(
    controlLine(
      "stop-twin",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", taskRowId(harness.emitted, "sess/task-4")],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-twin") !== undefined);
  agy.emit(twinEnd("twin-3", "failed"));
  if (aliases !== undefined) {
    agy.emit(twinEnd("twin-2", "completed"));
  }
  const endOf = (taskId: string): unknown =>
    harness.emitted.find((line) => line.subtype === "task_notification" && line.tool_use_id === taskId)
      ?.status;
  await waitUntil(() => endOf("twin-2") !== undefined && endOf("twin-3") !== undefined);
  gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "stop-twin")).toMatchObject({ response: { subtype: "success" } });
  expect(endOf("sess/task-4")).toBe("stopped");
  expect(endOf("twin-3")).toBe(expected);
  expect(endOf("twin-2")).toBe("completed");
});

test("a command whose process is already gone is answered as not stopped, and ends as agy reports it", async () => {
  const { harness } = await stopScenario("none");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: { subtype: "error", error: "stop_task: the command is no longer running" },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});

test("a command without a per-command cancellation handle is refused and keeps its reported outcome", async () => {
  const { harness } = await stopScenario("unidentified");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: {
      subtype: "error",
      error: "stop_task: Gemini provides no per-command cancellation handle, so nothing was stopped",
    },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});

test("when two running commands match, neither is signalled and the stop says why", async () => {
  const { harness } = await stopScenario("ambiguous");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: {
      subtype: "error",
      error: "stop_task: more than one command could belong to this task, so nothing was stopped",
    },
  });
  expect(notificationsOf(harness.emitted)).not.toContain("stopped");
});
