import { expect, test } from "bun:test";
import { updateEnvelope } from "./_acp-fake.ts";
import {
  acknowledged,
  emitManageSubagents,
  namedOverAcp,
  openScene,
  SUB_A,
  SUB_B,
  settled,
} from "./_acp-subagent-bind-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * What `agy`'s `manage_subagents` `kill` and `kill_all` end, in a turn and outside it: the subagent whose conversation
 * `agy` named, never a row a conversation is only guessed to be, and every subagent on `kill_all`.
 */

/** The steps of the parent's transcript the two spawns are acknowledged at. */
const STEP_A = 11;
const STEP_B = 12;

test("manage_subagents kill ends the subagent whose conversation agy named, ignoring failed and repeat kills", async () => {
  const scene = await openScene({ isResumed: false, spawns: ["sub-a", "sub-b"] });
  try {
    scene.agy.emit(namedOverAcp("sub-a", SUB_A));
    scene.agy.emit(namedOverAcp("sub-b", SUB_B));
    await waitUntil(() => scene.watch.boundId("sub-b") === SUB_B);
    emitManageSubagents(scene.agy, {
      toolCallId: "kill-fail",
      action: "kill",
      ids: [SUB_A],
      status: "failed",
    });
    await settled(scene, "kill-fail");
    expect(scene.endsOf("sub-a")).toEqual([]);

    emitManageSubagents(scene.agy, {
      toolCallId: "kill-a",
      action: "kill",
      ids: [SUB_A],
      status: "completed",
    });
    await waitUntil(() => scene.endsOf("sub-a").length === 1);
    expect(scene.endsOf("sub-a")).toEqual([
      expect.objectContaining({ status: "stopped", summary: "Stopped" }),
    ]);
    expect(scene.endsOf("sub-b")).toEqual([]);

    emitManageSubagents(scene.agy, {
      toolCallId: "kill-a-again",
      action: "kill",
      ids: [SUB_A],
      status: "completed",
    });
    await settled(scene, "kill-a-again");
    expect(scene.endsOf("sub-a")).toHaveLength(1);
  } finally {
    await scene.end();
  }
});

test("manage_subagents kill of a conversation no row is proven to own ends no row", async () => {
  const scene = await openScene({ isResumed: true, spawns: ["sub-a", "sub-b"] });
  try {
    scene.wake.emit(acknowledged(SUB_A, STEP_A));
    scene.wake.emit(acknowledged(SUB_B, STEP_B));
    emitManageSubagents(scene.agy, {
      toolCallId: "kill-a",
      action: "kill",
      ids: [SUB_A],
      status: "completed",
    });
    await settled(scene, "kill-a");
    expect(scene.endsOf("sub-a")).toEqual([]);
    expect(scene.endsOf("sub-b")).toEqual([]);
  } finally {
    await scene.end();
  }
});

test("manage_subagents kill_all outside a turn ends every subagent, pending ones too, without touching bash tasks", async () => {
  const scene = await openScene({ isResumed: false, spawns: ["sub-a", "sub-b"] });
  try {
    scene.wake.emit(acknowledged(SUB_A, STEP_A));
    scene.wake.emit(acknowledged(SUB_B, STEP_B));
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
    await waitUntil(() => scene.emitted.some((line) => line.type === "result"));
    scene.agy.emit(
      updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: "kill-all", status: "completed" }),
    );
    await waitUntil(() => scene.endsOf("sub-b").length === 1);
    expect(scene.endsOf("sub-a")).toEqual([
      expect.objectContaining({ status: "stopped", summary: "Stopped" }),
    ]);
    expect(scene.endsOf("sub-b")).toEqual([
      expect.objectContaining({ status: "stopped", summary: "Stopped" }),
    ]);
    expect(scene.endsOf("sess/task-99")).toEqual([]);
  } finally {
    await scene.end();
  }
});
