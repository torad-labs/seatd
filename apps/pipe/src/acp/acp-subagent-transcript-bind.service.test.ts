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
import { createFakeSubagentWatch, createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for parent-transcript subagent binding (when `agy acp` sends empty `tool_call_update`
 * frames on resumed sessions where brain-dir discovery is disabled, including post-timeout binding and
 * non-rebindability of retired ids) and `manage_subagents` `kill` / `kill_all` completion (in-turn,
 * outside-turn, and permission-prompted).
 */

const SUB_A = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
const SUB_B = "89a24c5d-39eb-4d85-a5d5-594c2b8d612d";
const SUB_C = "9ab35d6e-4afc-4e96-b6e6-6a5d3c9e723e";
const THIRD_SUBAGENT_COUNT = 3;

function subagentCall(toolCallId: string, prompt: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId,
    name: "invoke_subagent",
    title: "Reviewer",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", prompt],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
}

function emptyCompletedUpdate(toolCallId: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "completed",
    content: [],
  });
}

function spawnStep(conversationId: string): WakeupTranscriptStep {
  return {
    kind: "tool_result",
    status: "DONE",
    content: `Created At: 2026-12-11T14:47:56-06:00\nCompleted At: 2026-12-11T14:47:59-06:00\nCreated the following subagent:\n{"conversationId":"${conversationId}"}`,
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
    subagentConversationId: conversationId,
  };
}

function completedMessage(sender: string, summary: string): WakeupTranscriptStep {
  return { kind: "wakeup_message", sender, taskId: undefined, status: "completed", summary };
}

function notificationsFor(emitted: readonly JsonRecord[], toolUseId: string): readonly JsonRecord[] {
  return emitted.filter(
    (line) =>
      line.type === "system" &&
      line.subtype === "task_notification" &&
      stringField(line, "tool_use_id") === toolUseId,
  );
}

interface TwoSubagentScene {
  readonly agy: FakeAgy;
  readonly wake: ReturnType<typeof createFakeWakeupWatch>;
  readonly watch: ReturnType<typeof createFakeSubagentWatch>;
  readonly harness: SessionHarness;
  readonly input: ReturnType<typeof createLineStream>;
  readonly turnGate: PromiseWithResolvers<AcpAnswer>;
  readonly running: Promise<void>;
}

async function openTwoSubagentScene(options: { readonly isResumed: boolean }): Promise<TwoSubagentScene> {
  const wake = createFakeWakeupWatch();
  const watch = createFakeSubagentWatch();
  const turnGate = Promise.withResolvers<AcpAnswer>();
  let openMethod = "session/new";
  let argv: readonly string[] = [];
  if (options.isResumed) {
    openMethod = "session/resume";
    argv = ["--resume=claude-session-1"];
  }
  const agy = createFakeAgy((method, _params, self) => {
    if (method === openMethod) {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(subagentCall("sub-a", "Audit A"));
      self.emit(emptyCompletedUpdate("sub-a"));
      self.emit(subagentCall("sub-b", "Audit B"));
      self.emit(emptyCompletedUpdate("sub-b"));
      return turnGate.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv,
    agy,
    subagentWatch: watch.port,
    wakeupWatch: wake.port,
    ...(options.isResumed && {
      sessionMap: {
        read: () => Promise.resolve({ agySessionId: "agy-resumed-1", lastSyncedUuid: null }),
        write: () => Promise.resolve(),
      },
    }),
  });
  const input = createLineStream();
  const running = runAcpSession(harness.deps, input.iterable);
  input.push(controlLine("init-1", { subtype: "initialize" }));
  input.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Spawn two" } });
  await waitUntil(() => harness.emitted.filter((line) => line.subtype === "task_started").length === 2);
  return { agy, wake, watch, harness, input, turnGate, running };
}

function emitManageSubagents(
  agy: FakeAgy,
  options: {
    readonly toolCallId: string;
    readonly action: "kill" | "kill_all";
    readonly ids?: readonly string[] | undefined;
    readonly status: "completed" | "failed";
  },
): void {
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: options.toolCallId,
      name: "manage_subagents",
      rawInput: wireObject([
        ["Action", options.action],
        ["ConversationIds", options.ids],
      ]),
    }),
  );
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: options.toolCallId,
      status: options.status,
    }),
  );
}

test("binds resumed subagents through resumeFromEnd and post-timeout, closes on [Message], refuses stop_task, and retires completed ids", async () => {
  const scene = await openTwoSubagentScene({ isResumed: true });
  try {
    expect(scene.agy.calls.some((call) => call.method === "session/resume")).toBe(true);
    scene.watch.timeout("sub-a");
    scene.wake.write(spawnStep(SUB_A));
    scene.wake.write(spawnStep(SUB_B));
    scene.turnGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => scene.watch.boundId("sub-b") === SUB_B);
    expect(scene.watch.boundId("sub-a")).toBe(SUB_A);

    scene.input.push(
      controlLine("stop-a", {
        subtype: "stop_task",
        ...wireObject([["task_id", taskRowId(scene.harness.emitted, "sub-a")]]),
      }),
    );
    await waitUntil(() => findControlReply(scene.harness.emitted, "stop-a") !== undefined);
    expect(findControlReply(scene.harness.emitted, "stop-a")).toMatchObject({
      response: { subtype: "error" },
    });
    expect(scene.agy.calls.filter((call) => call.method === "session/cancel")).toEqual([]);

    scene.wake.emit(completedMessage(SUB_B, "B done"));
    scene.wake.emit(completedMessage(SUB_A, "A done"));
    expect(notificationsFor(scene.harness.emitted, "sub-b")).toEqual([
      expect.objectContaining({ status: "completed", summary: "B done" }),
    ]);
    expect(notificationsFor(scene.harness.emitted, "sub-a")).toEqual([
      expect.objectContaining({ status: "completed", summary: "A done" }),
    ]);

    // A later spawn must never re-bind the retired SUB_A id, and binds its own SUB_C cleanly.
    scene.agy.emit(subagentCall("sub-c", "Audit C"));
    scene.agy.emit(emptyCompletedUpdate("sub-c"));
    await waitUntil(
      () =>
        scene.harness.emitted.filter((line) => line.subtype === "task_started").length ===
        THIRD_SUBAGENT_COUNT,
    );
    scene.wake.emit(spawnStep(SUB_A));
    expect(scene.watch.boundId("sub-c")).toBeUndefined();
    scene.wake.emit(spawnStep(SUB_C));
    expect(scene.watch.boundId("sub-c")).toBe(SUB_C);
  } finally {
    scene.input.end();
    await scene.running;
  }
});

test("closes targeted subagent on manage_subagents kill, ignoring failed and repeat kills", async () => {
  const scene = await openTwoSubagentScene({ isResumed: false });
  try {
    scene.wake.emit(spawnStep(SUB_A));
    scene.wake.emit(spawnStep(SUB_B));
    emitManageSubagents(scene.agy, {
      toolCallId: "kill-fail",
      action: "kill",
      ids: [SUB_A],
      status: "failed",
    });
    await waitUntil(() =>
      scene.harness.emitted.some((line) => JSON.stringify(line).includes('"tool_use_id":"kill-fail"')),
    );
    expect(notificationsFor(scene.harness.emitted, "sub-a")).toEqual([]);

    emitManageSubagents(scene.agy, {
      toolCallId: "kill-a",
      action: "kill",
      ids: [SUB_A],
      status: "completed",
    });
    await waitUntil(() => notificationsFor(scene.harness.emitted, "sub-a").length === 1);
    expect(notificationsFor(scene.harness.emitted, "sub-a")).toEqual([
      expect.objectContaining({ status: "stopped", summary: "Stopped" }),
    ]);
    expect(notificationsFor(scene.harness.emitted, "sub-b")).toEqual([]);

    emitManageSubagents(scene.agy, {
      toolCallId: "kill-a-again",
      action: "kill",
      ids: [SUB_A],
      status: "completed",
    });
    await waitUntil(() =>
      scene.harness.emitted.some((line) => JSON.stringify(line).includes('"tool_use_id":"kill-a-again"')),
    );
    expect(notificationsFor(scene.harness.emitted, "sub-a")).toHaveLength(1);
    scene.turnGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  } finally {
    scene.input.end();
    await scene.running;
  }
});

test("closes subagents when manage_subagents kill_all completes outside a turn without touching bash tasks", async () => {
  const scene = await openTwoSubagentScene({ isResumed: false });
  try {
    scene.wake.emit(spawnStep(SUB_A));
    scene.wake.emit(spawnStep(SUB_B));
    scene.wake.emit({
      kind: "tool_result",
      status: "RUNNING",
      content: "Tool is running as a background task with task id: sess/task-99\nTask Description: sleep 60",
      backgroundTaskId: "sess/task-99",
      backgroundDescription: "sleep 60",
    });
    scene.agy.emit(
      updateEnvelope({
        sessionUpdate: "tool_call",
        toolCallId: "kill-all",
        name: "manage_subagents",
        rawInput: wireObject([["Action", "kill_all"]]),
      }),
    );
    scene.turnGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
    scene.agy.emit(
      updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: "kill-all", status: "completed" }),
    );
    await waitUntil(() => notificationsFor(scene.harness.emitted, "sub-b").length === 1);
    expect(notificationsFor(scene.harness.emitted, "sub-a")).toEqual([
      expect.objectContaining({ status: "stopped", summary: "Stopped" }),
    ]);
    expect(notificationsFor(scene.harness.emitted, "sub-b")).toEqual([
      expect.objectContaining({ status: "stopped", summary: "Stopped" }),
    ]);
    expect(notificationsFor(scene.harness.emitted, "sess/task-99")).toEqual([]);
  } finally {
    scene.input.end();
    await scene.running;
  }
});
