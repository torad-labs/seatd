import { expect, test } from "bun:test";
import {
  type DrawerScene,
  drawerScene,
  endByDriver,
  endsOf,
  GENERATION,
  listed,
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

test("the one row and the one acknowledgement of its own transcript are joined: its report ends the row, and no stop may cancel on it", () => {
  const scene = drawerScene();
  const row = spawn(scene, "sub-a");
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-a")).toBe(SUB_A);
  // Attributed, which is not authority: the conversation is not one a stop may cancel.
  expect(stoppable(scene, row)).toBeUndefined();

  expect(report(scene, SUB_A)).toBe(true);
  expect(endsOf(scene, "sub-a")).toEqual(["completed"]);
  expect(scene.logs).toEqual([]);
});

test("a step index met again in another conversation or connection binds nothing here, and the same step of this transcript still binds", () => {
  const scene = drawerScene();
  spawn(scene, "sub-a");
  // The steps of a conversation agy replaced, and of a connection before this one, count from the start too.
  scene.drawer.bindTranscriptSubagent({
    parentConversationId: "agy-parent-0",
    generation: GENERATION,
    stepIndex: STEP,
    conversationId: SUB_B,
  });
  scene.drawer.bindTranscriptSubagent({
    parentConversationId: PARENT,
    generation: OTHER_GENERATION,
    stepIndex: STEP,
    conversationId: SUB_C,
  });
  expect(scene.watch.boundId("sub-a")).toBeUndefined();
  expect(report(scene, SUB_B)).toBe(false);
  expect(report(scene, SUB_C)).toBe(false);
  expect(endsOf(scene, "sub-a")).toEqual([]);
  expect(scene.logs).toEqual([
    `seatd-pipe: a subagent acknowledgement bound no row (step=${STEP} generation=${GENERATION} key=foreign)`,
    `seatd-pipe: a subagent acknowledgement bound no row (step=${STEP} generation=${GENERATION} key=foreign)`,
  ]);

  // Neither took the step: this transcript's own acknowledgement at that step is the row's.
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-a")).toBe(SUB_A);
  expect(report(scene, SUB_A)).toBe(true);
  expect(endsOf(scene, "sub-a")).toEqual(["completed"]);
});

test("a step read again as acknowledging another conversation is believed for neither: the row attributed on it is unresolved again", () => {
  const scene = drawerScene();
  const row = spawn(scene, "sub-a");
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-a")).toBe(SUB_A);

  acknowledge(scene, SUB_B, STEP);
  expect(scene.watch.boundId("sub-a")).toBeUndefined();
  expect(report(scene, SUB_A)).toBe(false);
  expect(report(scene, SUB_B)).toBe(false);
  expect(endsOf(scene, "sub-a")).toEqual([]);
  expect(listed(scene)).toEqual([row]);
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

for (const [name, order] of WRITTEN_ORDERS) {
  test(`spawns made together and acknowledged ${name} are attributed nothing: no report ends either, and each is settled only by agy naming it on its stream`, () => {
    const scene = drawerScene();
    const rowA = spawn(scene, "sub-a");
    const rowB = spawn(scene, "sub-b");
    for (const [at, conversationId] of order.entries()) {
      acknowledge(scene, conversationId, STEP + at);
    }
    expect(scene.watch.boundId("sub-a")).toBeUndefined();
    expect(scene.watch.boundId("sub-b")).toBeUndefined();
    expect(report(scene, SUB_A)).toBe(false);
    expect(report(scene, SUB_B)).toBe(false);
    expect(stoppable(scene, rowA)).toBeUndefined();
    expect(stoppable(scene, rowB)).toBeUndefined();
    expect(listed(scene)).toEqual([rowA, rowB]);

    // agy names one on its stream: that row alone is settled, for a report and for a stop.
    nameByDriver(scene, { callId: "sub-b", conversationId: SUB_B });
    expect(stoppable(scene, rowB)).toBe(SUB_B);
    expect(stoppable(scene, rowA)).toBeUndefined();
    expect(report(scene, SUB_A)).toBe(false);
    expect(report(scene, SUB_B)).toBe(true);
    expect(endsOf(scene, "sub-b")).toEqual(["completed"]);
    expect(endsOf(scene, "sub-a")).toEqual([]);
    expect(listed(scene)).toEqual([rowA]);
  });
}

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

test("a spawn that failed unnamed while its acknowledgement waited does not leave that acknowledgement to the other: the failed spawn's report ends nothing of the row still running", () => {
  const scene = drawerScene();
  spawn(scene, "sub-a");
  const rowB = spawn(scene, "sub-b");
  // One acknowledgement, of the first spawn's conversation, read while two spawns could own it.
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-b")).toBeUndefined();

  // agy ends the first spawn on its stream and names no conversation: its row's end says nothing of the
  // acknowledgement.
  endByDriver(scene, "sub-a", "failed");
  expect(endsOf(scene, "sub-a")).toEqual(["failed"]);
  expect(scene.watch.boundId("sub-b")).toBeUndefined();

  expect(report(scene, SUB_A)).toBe(false);
  expect(endsOf(scene, "sub-b")).toEqual([]);
  expect(listed(scene)).toEqual([rowB]);
  expect(stoppable(scene, rowB)).toBeUndefined();

  // The second acknowledgement is one of each, with no one pairing: the row is settled only by the name its own call
  // gives.
  acknowledge(scene, SUB_B, STEP + 1);
  expect(scene.watch.boundId("sub-b")).toBeUndefined();
  expect(report(scene, SUB_B)).toBe(false);
  nameByDriver(scene, { callId: "sub-b", conversationId: SUB_B });
  expect(report(scene, SUB_B)).toBe(true);
  expect(endsOf(scene, "sub-b")).toEqual(["completed"]);
});

test("a spawn agy named on its stream before it failed is told from the other: the acknowledgement left over is the other row's", () => {
  const scene = drawerScene();
  spawn(scene, "sub-a");
  spawn(scene, "sub-b");
  acknowledge(scene, SUB_B, STEP);
  // The distinct name is what tells the two apart; the failure that follows adds nothing.
  nameByDriver(scene, { callId: "sub-a", conversationId: SUB_A });
  expect(scene.watch.boundId("sub-b")).toBe(SUB_B);
  endByDriver(scene, "sub-a", "failed");
  expect(report(scene, SUB_A)).toBe(false);
  expect(report(scene, SUB_B)).toBe(true);
  expect(endsOf(scene, "sub-a")).toEqual(["failed"]);
  expect(endsOf(scene, "sub-b")).toEqual(["completed"]);
});

test("a spawn that failed unnamed before the acknowledgement was read is still one it could be of: the failed spawn's report ends nothing, and the row left running stays unbound", () => {
  const scene = drawerScene();
  spawn(scene, "sub-a");
  const rowB = spawn(scene, "sub-b");
  endByDriver(scene, "sub-a", "failed");
  // Read only now, as a transcript read after the pipe is: it may be the failed spawn's.
  acknowledge(scene, SUB_A, STEP);
  expect(scene.watch.boundId("sub-b")).toBeUndefined();

  expect(report(scene, SUB_A)).toBe(false);
  expect(endsOf(scene, "sub-b")).toEqual([]);
  expect(listed(scene)).toEqual([rowB]);
  expect(stoppable(scene, rowB)).toBeUndefined();

  // Only its own call settles the row: the name it gives, and then its report.
  nameByDriver(scene, { callId: "sub-b", conversationId: SUB_B });
  expect(report(scene, SUB_A)).toBe(false);
  expect(report(scene, SUB_B)).toBe(true);
  expect(endsOf(scene, "sub-b")).toEqual(["completed"]);
});

test("a spawn that ended alone and is acknowledged late has had its acknowledgement: the next spawn's is told from it and bound", () => {
  const scene = drawerScene();
  spawn(scene, "sub-a");
  endByDriver(scene, "sub-a", "failed");
  acknowledge(scene, SUB_A, STEP);

  spawn(scene, "sub-c");
  acknowledge(scene, SUB_C, STEP + 1);
  expect(scene.watch.boundId("sub-c")).toBe(SUB_C);
  expect(report(scene, SUB_A)).toBe(false);
  expect(report(scene, SUB_C)).toBe(true);
  expect(endsOf(scene, "sub-c")).toEqual(["completed"]);
});

test("a spawn that ended unnamed and was never acknowledged leaves a later spawn's acknowledgement ambiguous: it attributes nothing, and the row ends only on its own call's word", () => {
  const scene = drawerScene();
  spawn(scene, "sub-a");
  endByDriver(scene, "sub-a", "failed");

  const rowC = spawn(scene, "sub-c");
  // It may be the failed spawn's, read late: nothing tells the two apart.
  acknowledge(scene, SUB_C, STEP);
  expect(scene.watch.boundId("sub-c")).toBeUndefined();
  expect(report(scene, SUB_C)).toBe(false);
  expect(endsOf(scene, "sub-c")).toEqual([]);
  expect(listed(scene)).toEqual([rowC]);

  endByDriver(scene, "sub-c", "failed");
  expect(endsOf(scene, "sub-c")).toEqual(["failed"]);
  expect(listed(scene)).toEqual([]);
});
