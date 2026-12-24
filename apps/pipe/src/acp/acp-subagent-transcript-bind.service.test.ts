import { expect, test } from "bun:test";
import { controlLine, findControlReply, taskRowId } from "./_acp-fake.ts";
import { STOP_NOT_CONFIRMED } from "./_acp-stop-connection-scene.ts";
import {
  acknowledged,
  GENERATION,
  namedByDriver,
  openScene,
  reported,
  SUB_A,
  SUB_B,
  SUB_C,
} from "./_acp-subagent-bind-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, wireObject } from "./acp-json.policy.ts";

/*
 * Which subagent row a conversation is bound to when `agy` acknowledges it only in the parent's transcript, as it does
 * on a resumed session whose calls' results name none: the acknowledgement carries no call id, so it binds on the whole
 * key of the join (the conversation and connection it was read for, its step, and the one row that could own it) and
 * never by the order rows or acknowledgements came in. Rows whose conversations cannot be told apart, or whose
 * acknowledgement is missing a part of its key, stay unresolved: no report that names one of those conversations ends
 * either, and a stop of one is refused, saying why, with nothing cancelled.
 */

const NOT_STOPPED =
  "stop_task: the subagent's conversation is not known, so it was not stopped; ask Gemini to stop it";
/** The steps of the parent's transcript the scenes' acknowledgements are written at, in the order they are read. */
const STEP = 11;
const NEXT_STEP = 12;
const LATER_STEP = 20;
const LAST_STEP = 21;

/** The rows listed to Desktop in the frame written right after the reply to `requestId`; none when it is no list. */
function listedAfter(emitted: readonly JsonRecord[], requestId: string): readonly unknown[] | undefined {
  const reply = findControlReply(emitted, requestId);
  if (reply === undefined) {
    return undefined;
  }
  const next = emitted[emitted.indexOf(reply) + 1];
  if (next?.subtype !== "background_tasks_changed") {
    return undefined;
  }
  return arrayField(next, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

test("the one subagent without a conversation takes the one acknowledged: its report ends it, no stop cancels on it, and a retired conversation is no later row's", async () => {
  const scene = await openScene({ isResumed: true, spawns: ["sub-a"] });
  try {
    expect(scene.agy.calls.some((call) => call.method === "reopen")).toBe(true);
    // The search by prompt gave up: the acknowledgement that comes after is still the row's.
    scene.watch.timeout("sub-a");
    scene.wake.write(acknowledged(SUB_A, STEP));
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
    // A conversation is acknowledged once: written again at a later step, it is no other spawn's.
    scene.wake.emit(acknowledged(SUB_A, LATER_STEP));
    expect(scene.watch.boundId("sub-c")).toBeUndefined();
    scene.wake.emit(acknowledged(SUB_C, LAST_STEP));
    expect(scene.watch.boundId("sub-c")).toBe(SUB_C);
    // No report went unplaced: the one line is the refused stop's own.
    expect(scene.logs).toEqual([
      `seatd-pipe: stop_task answered (request=stop-a generation=${GENERATION} task=sub-a owner=subagent outcome=unnamed reply=error)`,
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
      for (const [at, conversationId] of order.entries()) {
        scene.wake.emit(acknowledged(conversationId, STEP + at));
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
        `seatd-pipe: an agy message changed no task (request=unnumbered generation=${GENERATION} kind=report:completed result=unbound)`,
        `seatd-pipe: an agy message changed no task (request=unnumbered generation=${GENERATION} kind=report:completed result=unbound)`,
      ]);

      // Both acknowledgements are in: the next one read is the next subagent's.
      await scene.spawn("sub-c");
      scene.wake.emit(acknowledged(SUB_C, LATER_STEP));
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

test("a pending subagent takes the acknowledgement left over once agy names its sibling's conversation on its stream", async () => {
  const scene = await openScene({ isResumed: true, spawns: ["sub-a", "sub-b"] });
  try {
    scene.wake.emit(acknowledged(SUB_A, STEP));
    expect(scene.watch.boundId("sub-a")).toBeUndefined();
    expect(scene.watch.boundId("sub-b")).toBeUndefined();

    scene.agy.emit(namedByDriver("sub-b", SUB_B));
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

    scene.wake.emit(acknowledged(SUB_B, STEP));
    scene.wake.emit(acknowledged(SUB_A, NEXT_STEP));
    expect(scene.cancels()).toEqual([]);
    expect(findControlReply(scene.emitted, "stop-a")).toBeUndefined();

    scene.agy.emit(namedByDriver("sub-b", SUB_B));
    await waitUntil(() => findControlReply(scene.emitted, "stop-b") !== undefined);
    expect(scene.cancels()).toEqual([SUB_B]);
    expect(findControlReply(scene.emitted, "stop-a")).toBeUndefined();

    scene.agy.emit(namedByDriver("sub-a", SUB_A));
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

    scene.wake.emit(acknowledged(SUB_A, STEP));
    await waitUntil(() => findControlReply(scene.emitted, "stop-a") !== undefined);
    expect(findControlReply(scene.emitted, "stop-a")).toMatchObject({ response: { subtype: "error" } });
    expect(scene.cancels()).toEqual([]);
    expect(scene.endsOf("sub-a")).toEqual([]);
    expect(scene.isRunning("sub-a")).toBe(true);
  } finally {
    await scene.end();
  }
});

test("a subagent bound only by its acknowledgement is unresolved to a stop: refused saying why, nothing cancelled, never confirmed and never left pending", async () => {
  const scene = await openScene({ isResumed: true, spawns: ["sub-a"] });
  try {
    scene.wake.emit(acknowledged(SUB_A, STEP));
    expect(scene.watch.boundId("sub-a")).toBe(SUB_A);

    scene.stop("stop-a", "sub-a");
    await waitUntil(() => findControlReply(scene.emitted, "stop-a") !== undefined);
    // Refused with a plain error, so a later Stop is still offered, and listed again at once as still running.
    expect(findControlReply(scene.emitted, "stop-a")).toEqual({
      type: "control_response",
      response: { subtype: "error", ...wireObject([["request_id", "stop-a"]]), error: NOT_STOPPED },
    });
    expect(listedAfter(scene.emitted, "stop-a")).toEqual([taskRowId(scene.emitted, "sub-a")]);
    expect(scene.cancels()).toEqual([]);
    expect(scene.endsOf("sub-a")).toEqual([]);
    expect(scene.logs).toEqual([
      `seatd-pipe: stop_task answered (request=stop-a generation=${GENERATION} task=sub-a owner=subagent outcome=unnamed reply=error)`,
    ]);

    // No stop was made, so none is left on the row: the end agy reports is the subagent's own, whatever it is.
    scene.wake.emit(reported(SUB_A, "A failed", "failed"));
    expect(scene.endsOf("sub-a")).toEqual([
      expect.objectContaining({ status: "failed", summary: "A failed" }),
    ]);
    expect(scene.cancels()).toEqual([]);
  } finally {
    await scene.end();
  }
});

test("subagents spawned together whose acknowledgements cannot be told apart are unresolved: a stop of one is refused, cancels nothing and ends neither", async () => {
  const scene = await openScene({ isResumed: false, spawns: ["sub-a", "sub-b"] });
  try {
    scene.wake.emit(acknowledged(SUB_A, STEP));
    scene.wake.emit(acknowledged(SUB_B, NEXT_STEP));
    expect(scene.watch.boundId("sub-a")).toBeUndefined();
    expect(scene.watch.boundId("sub-b")).toBeUndefined();

    // The stop waits only while agy may still name the conversation; the search for it over, it is refused.
    scene.stop("stop-a", "sub-a");
    scene.input.push(controlLine("after", { subtype: "stop_task", ...wireObject([["task_id", "no-row"]]) }));
    await waitUntil(() => findControlReply(scene.emitted, "after") !== undefined);
    scene.watch.timeout("sub-a");
    await waitUntil(() => findControlReply(scene.emitted, "stop-a") !== undefined);
    expect(findControlReply(scene.emitted, "stop-a")).toMatchObject({
      response: { subtype: "error", error: NOT_STOPPED },
    });
    expect(findControlReply(scene.emitted, "stop-a")?.response).not.toHaveProperty("error_code");

    scene.wake.emit(reported(SUB_A, "A done"));
    scene.wake.emit(reported(SUB_B, "B done"));
    expect(scene.cancels()).toEqual([]);
    expect(scene.endsOf("sub-a")).toEqual([]);
    expect(scene.endsOf("sub-b")).toEqual([]);
    expect(scene.isRunning("sub-a")).toBe(true);
    expect(scene.isRunning("sub-b")).toBe(true);
  } finally {
    await scene.end();
  }
});

const INCOMPLETE: readonly (readonly [
  name: string,
  scene: { readonly isNamed: boolean; readonly stepIndex: number | undefined },
  line: string,
])[] = [
  [
    "names no step",
    { isNamed: true, stepIndex: undefined },
    `seatd-pipe: a subagent acknowledgement bound no row (step=unnumbered generation=${GENERATION} key=incomplete)`,
  ],
  [
    "is read for a connection that gives itself no name",
    { isNamed: false, stepIndex: STEP },
    `seatd-pipe: a subagent acknowledgement bound no row (step=${STEP} generation=unknown key=incomplete)`,
  ],
];

for (const [name, { isNamed, stepIndex }, line] of INCOMPLETE) {
  test(`an acknowledgement that ${name} attributes nothing: the one row it could be of stays unresolved, and its report ends nothing`, async () => {
    const scene = await openScene({ isResumed: true, spawns: ["sub-a"], isNamed });
    try {
      scene.wake.emit(acknowledged(SUB_A, stepIndex));
      expect(scene.watch.boundId("sub-a")).toBeUndefined();

      scene.wake.emit(reported(SUB_A, "A done"));
      expect(scene.endsOf("sub-a")).toEqual([]);
      expect(scene.isRunning("sub-a")).toBe(true);
      expect(scene.logs.filter((said) => said.includes("acknowledgement"))).toEqual([line]);

      scene.watch.timeout("sub-a");
      scene.stop("stop-a", "sub-a");
      await waitUntil(() => findControlReply(scene.emitted, "stop-a") !== undefined);
      expect(findControlReply(scene.emitted, "stop-a")).toMatchObject({
        response: { subtype: "error", error: NOT_STOPPED },
      });
      expect(scene.cancels()).toEqual([]);
      expect(scene.endsOf("sub-a")).toEqual([]);
    } finally {
      await scene.end();
    }
  });
}
