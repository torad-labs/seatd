import { expect, test } from "bun:test";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import {
  type DrawerScene,
  drawerScene,
  endByDriver,
  endsOf,
  GENERATION,
  nameByDriver,
  PARENT,
  spawn,
} from "./_acp-subagent-drawer-scene.ts";

/*
 * Which subagent row an acknowledgement read from the parent's transcript is attributed to, as the drawer holds it:
 * on the whole key of the join, or nothing. A step index is only a count within one conversation's transcript as
 * one connection read it, so the same number met again (another conversation, another connection, or the same step
 * naming another conversation) never binds a row by itself. Spawns made together are told apart by nothing in the
 * transcript and stay unresolved. An attribution lets a report end its row and is never what a stop cancels on.
 */

const SUB_A = "78f13b4c-28da-4c74-94c4-483b1a7c501c";
const SUB_B = "89a24c5d-39eb-4d85-a5d5-594c2b8d612d";
const SUB_C = "9ab35d6e-4afc-4e96-b6e6-6a5d3c9e723e";
const STEP = 7;
/** A step after every other a test reads. */
const LAST_STEP = 10;
const OTHER_GENERATION = "00000000000000000000000000000000.2";

/** `agy` acknowledges a spawn at a step of this drawer's own transcript, as its own connection reads it. */
function acknowledge(scene: DrawerScene, conversationId: string, stepIndex: number): void {
  scene.drawer.bindTranscriptSubagent({
    parentConversationId: PARENT,
    generation: GENERATION,
    stepIndex,
    conversationId,
  });
}

/** The conversation writes a report to its parent; whether a row ended on it. */
function report(scene: DrawerScene, conversationId: string): boolean {
  return scene.drawer.completeExternalTask(conversationId, { status: "completed", summary: "Done" });
}

/** The conversation a stop of the row would cancel; none when no conversation is proven for a stop. */
function stoppable(scene: DrawerScene, row: string): string | undefined {
  const target = scene.drawer.taskToStop(row);
  if (target.kind !== "subagent") {
    throw new Error(`the row is no subagent's: ${target.kind}`);
  }
  return target.conversationId;
}

test("only this transcript's acknowledgement can join the row, and it grants reporting but not Stop", () => {
  const scene = drawerScene();
  const row = spawn(scene, "sub-a");
  const foreign = `seatd-pipe: a subagent acknowledgement bound no row (step=${STEP} generation=${GENERATION} key=foreign)`;
  for (const [parentConversationId, generation, conversationId] of [
    ["agy-parent-0", GENERATION, SUB_B],
    [PARENT, OTHER_GENERATION, SUB_C],
  ] as const) {
    scene.drawer.bindTranscriptSubagent({
      parentConversationId,
      generation,
      stepIndex: STEP,
      conversationId,
    });
    expect(scene.watch.boundId("sub-a"), conversationId).toBeUndefined();
    expect(report(scene, conversationId), conversationId).toBe(false);
    expect(endsOf(scene, "sub-a"), conversationId).toEqual([]);
  }
  expect(scene.logs).toEqual([foreign, foreign]);
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-a")).toBe(SUB_A);
  expect(stoppable(scene, row)).toBeUndefined();
  expect(report(scene, SUB_A)).toBe(true);
  expect(endsOf(scene, "sub-a")).toEqual(["completed"]);
  expect(scene.logs).toEqual([foreign, foreign]);
});

test("a step read again as acknowledging another conversation is believed for neither: the row attributed on it is unresolved again", () => {
  const scene = drawerScene();
  const row = spawn(scene, "sub-a");
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-a")).toBe(SUB_A);

  expect(scene.logs).toEqual([]);
  acknowledge(scene, SUB_B, STEP);
  expect(scene.watch.boundId("sub-a")).toBeUndefined();
  expect(report(scene, SUB_A)).toBe(false);
  expect(report(scene, SUB_B)).toBe(false);
  expect(endsOf(scene, "sub-a")).toEqual([]);
  expect(listedRowsOf(scene.frames)).toEqual([row]);
  expect(scene.logs).toEqual([
    `seatd-pipe: a subagent acknowledgement bound no row (step=${STEP} generation=${GENERATION} key=disputed)`,
  ]);

  // The row takes no later acknowledgement either: only agy naming its conversation on its stream settles it.
  acknowledge(scene, SUB_C, STEP + 1);
  expect(scene.watch.boundId("sub-a")).toBeUndefined();
  nameByDriver(scene, { callId: "sub-a", conversationId: SUB_A });
  expect(stoppable(scene, row)).toBe(SUB_A);
  expect(report(scene, SUB_A)).toBe(true);
  expect(endsOf(scene, "sub-a")).toEqual(["completed"]);
});

test("a step or a conversation read again is a repeat: an acknowledgement is taken once, and is no later spawn's", () => {
  const scene = drawerScene();
  spawn(scene, "sub-a");
  spawn(scene, "sub-b");
  // Two rows and their two acknowledgements cannot be told apart: both are spent.
  acknowledge(scene, SUB_A, STEP);
  acknowledge(scene, SUB_B, STEP + 1);
  expect(scene.watch.boundId("sub-a")).toBeUndefined();
  expect(scene.watch.boundId("sub-b")).toBeUndefined();

  spawn(scene, "sub-c");
  // Read again, at its own step or written anew at a later one, neither is the new spawn's.
  acknowledge(scene, SUB_A, STEP);
  acknowledge(scene, SUB_B, STEP + 2);
  expect(scene.watch.boundId("sub-c")).toBeUndefined();

  acknowledge(scene, SUB_C, LAST_STEP);
  expect(scene.watch.boundId("sub-c")).toBe(SUB_C);
  expect(scene.logs).toEqual([]);
});

const WRITTEN_ORDERS: readonly (readonly [name: string, order: readonly string[]])[] = [
  ["in spawn order", [SUB_A, SUB_B]],
  ["against spawn order", [SUB_B, SUB_A]],
];

test("simultaneous spawns stay unbound in either acknowledgement order until agy names the exact call", () => {
  for (const [name, order] of WRITTEN_ORDERS) {
    const scene = drawerScene();
    const rowA = spawn(scene, "sub-a");
    const rowB = spawn(scene, "sub-b");
    for (const [at, conversationId] of order.entries()) {
      acknowledge(scene, conversationId, STEP + at);
    }
    expect(scene.watch.boundId("sub-a"), name).toBeUndefined();
    expect(scene.watch.boundId("sub-b"), name).toBeUndefined();
    expect(report(scene, SUB_A), name).toBe(false);
    expect(report(scene, SUB_B), name).toBe(false);
    expect(stoppable(scene, rowA), name).toBeUndefined();
    expect(stoppable(scene, rowB), name).toBeUndefined();
    expect(listedRowsOf(scene.frames), name).toEqual([rowA, rowB]);

    // agy names one on its stream: that row alone is settled, for a report and for a stop.
    nameByDriver(scene, { callId: "sub-b", conversationId: SUB_B });
    expect(stoppable(scene, rowB), name).toBe(SUB_B);
    expect(stoppable(scene, rowA), name).toBeUndefined();
    expect(report(scene, SUB_A), name).toBe(false);
    expect(report(scene, SUB_B), name).toBe(true);
    expect(endsOf(scene, "sub-b"), name).toEqual(["completed"]);
    expect(endsOf(scene, "sub-a"), name).toEqual([]);
    expect(listedRowsOf(scene.frames), name).toEqual([rowA]);
  }
});

test("a spawn acknowledged while another waits takes what is left once agy names the other on its stream", () => {
  const scene = drawerScene();
  const rowA = spawn(scene, "sub-a");
  spawn(scene, "sub-b");
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-a")).toBeUndefined();

  nameByDriver(scene, { callId: "sub-b", conversationId: SUB_B });
  expect(scene.watch.boundId("sub-b")).toBe(SUB_B);
  expect(scene.watch.boundId("sub-a")).toBe(SUB_A);
  // The acknowledgement left over is the other row's to end on, and still not one to cancel on.
  expect(stoppable(scene, rowA)).toBeUndefined();
  expect(report(scene, SUB_A)).toBe(true);
  expect(endsOf(scene, "sub-a")).toEqual(["completed"]);
});

test("an unnamed failure never donates its acknowledgement to the surviving row, in either order", () => {
  for (const when of ["before failure", "after failure"]) {
    const scene = drawerScene();
    spawn(scene, "sub-a");
    const rowB = spawn(scene, "sub-b");
    if (when === "before failure") {
      acknowledge(scene, SUB_A, STEP);
    }
    expect(scene.watch.boundId("sub-b"), when).toBeUndefined();
    endByDriver(scene, "sub-a", "failed");
    if (when === "after failure") {
      acknowledge(scene, SUB_A, STEP);
    }
    expect(endsOf(scene, "sub-a"), when).toEqual(["failed"]);
    expect(scene.watch.boundId("sub-b"), when).toBeUndefined();
    expect(report(scene, SUB_A), when).toBe(false);
    expect(endsOf(scene, "sub-b"), when).toEqual([]);
    expect(listedRowsOf(scene.frames), when).toEqual([rowB]);
    expect(stoppable(scene, rowB), when).toBeUndefined();
    if (when === "before failure") {
      acknowledge(scene, SUB_B, STEP + 1);
    }
    expect(scene.watch.boundId("sub-b"), when).toBeUndefined();
    expect(report(scene, SUB_B), when).toBe(false);
    nameByDriver(scene, { callId: "sub-b", conversationId: SUB_B });
    expect(report(scene, SUB_A), when).toBe(false);
    expect(report(scene, SUB_B), when).toBe(true);
    expect(endsOf(scene, "sub-b"), when).toEqual(["completed"]);
  }
});

test("a later row can bind only after the failed spawn's own acknowledgement has been accounted for", () => {
  for (const [label, id, step, outcome] of [
    ["acknowledged", SUB_C, STEP + 1, "completed"],
    ["unnamed", undefined, STEP, "failed"],
  ] as const) {
    const scene = drawerScene();
    spawn(scene, "sub-a");
    endByDriver(scene, "sub-a", "failed");
    if (id !== undefined) {
      acknowledge(scene, SUB_A, STEP);
    }
    const row = spawn(scene, "sub-c");
    acknowledge(scene, SUB_C, step);
    expect(scene.watch.boundId("sub-c"), label).toBe(id);
    expect(report(scene, SUB_A), label).toBe(false);
    expect(report(scene, SUB_C), label).toBe(id !== undefined);
    const initialEnds: string[] = [];
    const waiting: string[] = [];
    if (id === undefined) {
      waiting.push(row);
    } else {
      initialEnds.push(outcome);
    }
    expect(endsOf(scene, "sub-c"), label).toEqual(initialEnds);
    expect(listedRowsOf(scene.frames), label).toEqual(waiting);

    endByDriver(scene, "sub-c", "failed");
    expect(endsOf(scene, "sub-c"), label).toEqual([outcome]);
    expect(listedRowsOf(scene.frames), label).toEqual([]);
  }
});
