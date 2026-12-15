import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { STOP_NOT_CONFIRMED } from "./_acp-stop-connection-scene.ts";
import {
  acknowledged,
  namedOverAcp,
  openScene,
  reported,
  SUB_A,
  SUB_B,
  SUB_C,
} from "./_acp-subagent-bind-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Which subagent row a conversation is bound to when `agy` acknowledges it only in the parent's transcript, as it does
 * on a resumed session whose ACP results name none: the acknowledgement carries no call id, so it binds as the one
 * row's that could own it and never by the order rows or acknowledgements came in. Rows whose conversations cannot be
 * told apart stay pending: no report or stop that names one of those conversations touches either.
 */

test("the one subagent without a conversation takes the one acknowledged: its report ends it, no stop cancels on it, and a retired conversation is no later row's", async () => {
  const scene = await openScene({ isResumed: true, spawns: ["sub-a"] });
  try {
    expect(scene.agy.calls.some((call) => call.method === "session/resume")).toBe(true);
    // The search by prompt gave up: the acknowledgement that comes after is still the row's.
    scene.watch.timeout("sub-a");
    scene.wake.write(acknowledged(SUB_A));
    scene.turnGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => scene.watch.boundId("sub-a") === SUB_A);

    scene.stop("stop-a", "sub-a");
    await waitUntil(() => findControlReply(scene.emitted, "stop-a") !== undefined);
    expect(findControlReply(scene.emitted, "stop-a")).toMatchObject({ response: { subtype: "error" } });
    expect(scene.cancels()).toEqual([]);

    scene.wake.emit(reported(SUB_A, "A done"));
    expect(scene.endsOf("sub-a")).toEqual([
      expect.objectContaining({ status: "completed", summary: "A done" }),
    ]);

    await scene.spawn("sub-c");
    scene.wake.emit(acknowledged(SUB_A));
    expect(scene.watch.boundId("sub-c")).toBeUndefined();
    scene.wake.emit(acknowledged(SUB_C));
    expect(scene.watch.boundId("sub-c")).toBe(SUB_C);
    // No report went unplaced: the one line is the refused stop's own.
    expect(scene.logs).toEqual([
      "seatd-pipe: stop_task answered (request=stop-a generation=unknown task=sub-a owner=subagent outcome=unnamed reply=error)",
    ]);
  } finally {
    await scene.end();
  }
});

const ACKNOWLEDGED_ORDERS: readonly (readonly [name: string, order: readonly string[]])[] = [
  ["in spawn order", [SUB_A, SUB_B]],
  ["against spawn order", [SUB_B, SUB_A]],
];

for (const [name, order] of ACKNOWLEDGED_ORDERS) {
  test(`two pending subagents acknowledged ${name} stay pending: no report ends either, and the next subagent is still told from them`, async () => {
    const scene = await openScene({ isResumed: true, spawns: ["sub-a", "sub-b"] });
    try {
      for (const conversationId of order) {
        scene.wake.emit(acknowledged(conversationId));
      }
      expect(scene.watch.boundId("sub-a")).toBeUndefined();
      expect(scene.watch.boundId("sub-b")).toBeUndefined();

      scene.wake.emit(reported(SUB_B, "B done"));
      scene.wake.emit(reported(SUB_A, "A done"));
      expect(scene.endsOf("sub-a")).toEqual([]);
      expect(scene.endsOf("sub-b")).toEqual([]);
      expect(scene.isRunning("sub-a")).toBe(true);
      expect(scene.isRunning("sub-b")).toBe(true);
      expect(scene.logs).toEqual([
        "seatd-pipe: an agy message changed no task (request=unnumbered generation=unknown kind=report:completed result=unbound)",
        "seatd-pipe: an agy message changed no task (request=unnumbered generation=unknown kind=report:completed result=unbound)",
      ]);

      // Both acknowledgements are in: the next one read is the next subagent's.
      await scene.spawn("sub-c");
      scene.wake.emit(acknowledged(SUB_C));
      expect(scene.watch.boundId("sub-c")).toBe(SUB_C);
      scene.wake.emit(reported(SUB_C, "C done"));
      expect(scene.endsOf("sub-c")).toEqual([
        expect.objectContaining({ status: "completed", summary: "C done" }),
      ]);
      expect(scene.endsOf("sub-a")).toEqual([]);
      expect(scene.endsOf("sub-b")).toEqual([]);
    } finally {
      await scene.end();
    }
  });
}

test("a pending subagent takes the acknowledgement left over once agy names its sibling's conversation over ACP", async () => {
  const scene = await openScene({ isResumed: true, spawns: ["sub-a", "sub-b"] });
  try {
    scene.wake.emit(acknowledged(SUB_A));
    expect(scene.watch.boundId("sub-a")).toBeUndefined();
    expect(scene.watch.boundId("sub-b")).toBeUndefined();

    scene.agy.emit(namedOverAcp("sub-b", SUB_B));
    await waitUntil(() => scene.watch.boundId("sub-b") === SUB_B);
    expect(scene.watch.boundId("sub-a")).toBe(SUB_A);

    scene.wake.emit(reported(SUB_A, "A done"));
    expect(scene.endsOf("sub-a")).toEqual([
      expect.objectContaining({ status: "completed", summary: "A done" }),
    ]);
    expect(scene.endsOf("sub-b")).toEqual([]);
    expect(scene.isRunning("sub-b")).toBe(true);
  } finally {
    await scene.end();
  }
});

test("an early stop of a pending subagent cancels nothing on an acknowledgement or a sibling's name, and exactly its own conversation once agy names it", async () => {
  const scene = await openScene({ isResumed: false, spawns: ["sub-a", "sub-b"] });
  try {
    scene.stop("stop-a", "sub-a");
    scene.stop("stop-b", "sub-b");
    scene.input.push(controlLine("after", { subtype: "stop_task", ...wireObject([["task_id", "no-row"]]) }));
    // Requests are answered in order, so both stops have been read.
    await waitUntil(() => findControlReply(scene.emitted, "after") !== undefined);
    expect(findControlReply(scene.emitted, "stop-a")).toBeUndefined();
    expect(findControlReply(scene.emitted, "stop-b")).toBeUndefined();

    scene.wake.emit(acknowledged(SUB_B));
    scene.wake.emit(acknowledged(SUB_A));
    expect(scene.cancels()).toEqual([]);
    expect(findControlReply(scene.emitted, "stop-a")).toBeUndefined();

    scene.agy.emit(namedOverAcp("sub-b", SUB_B));
    await waitUntil(() => findControlReply(scene.emitted, "stop-b") !== undefined);
    expect(scene.cancels()).toEqual([SUB_B]);
    expect(findControlReply(scene.emitted, "stop-a")).toBeUndefined();

    scene.agy.emit(namedOverAcp("sub-a", SUB_A));
    await waitUntil(() => findControlReply(scene.emitted, "stop-a") !== undefined);
    expect(findControlReply(scene.emitted, "stop-a")).toMatchObject({
      response: { subtype: "error", error: STOP_NOT_CONFIRMED },
    });
    expect(scene.cancels()).toEqual([SUB_B, SUB_A]);
    // A cancel is a request: only what agy says of the subagent ends its row, and neither stop is called done.
    expect(scene.endsOf("sub-a")).toEqual([]);
    expect(scene.endsOf("sub-b")).toEqual([]);
  } finally {
    await scene.end();
  }
});

test("an early stop of the only pending subagent is answered as not made when its conversation is only acknowledged", async () => {
  const scene = await openScene({ isResumed: true, spawns: ["sub-a"] });
  try {
    scene.stop("stop-a", "sub-a");
    scene.input.push(controlLine("after", { subtype: "stop_task", ...wireObject([["task_id", "no-row"]]) }));
    await waitUntil(() => findControlReply(scene.emitted, "after") !== undefined);
    expect(findControlReply(scene.emitted, "stop-a")).toBeUndefined();

    scene.wake.emit(acknowledged(SUB_A));
    await waitUntil(() => findControlReply(scene.emitted, "stop-a") !== undefined);
    expect(findControlReply(scene.emitted, "stop-a")).toMatchObject({ response: { subtype: "error" } });
    expect(scene.cancels()).toEqual([]);
    expect(scene.endsOf("sub-a")).toEqual([]);
    expect(scene.isRunning("sub-a")).toBe(true);
  } finally {
    await scene.end();
  }
});
