import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  endsOf,
  leftRunningText,
  listedRows,
  rowsOf,
  type Scene,
  SLEEP,
  STEP_A,
  STEP_B,
  STEP_C,
  sceneOf,
  TURN_CANCELLED,
  taskName,
} from "./_acp-task-lifecycle-scene.ts";
import { launchToken } from "./_acp-task-lifecycle-witness.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * How the row of a command ends whose turn was interrupted from under it. The interrupt tells it no end. It ends
 * once: with what `agy` reports, or once the connection's witness, asked to watch its launch and signal nothing, has
 * seen that launch gone, or when a stop of it finds the launch gone. An end the witness saw is one nobody reported:
 * the row is told that it no longer runs and leaves the list, and is told no terminal status. Which launch is the
 * command's is read from a real witness folder (`_acp-task-lifecycle-witness.ts`). What the process table shows of
 * that launch is the edge here: the test says what was seen. The same ends over real shells and the real table are
 * in `acp-task-unconfirmed.service.integration.test.ts`.
 */

afterAll(endOwned);

const GONE = "No longer running; its outcome was not reported.";

/** How often the row was told that it no longer runs, its outcome unreported. */
function toldGone(scene: Scene, rowId: string): number {
  return scene.frames.filter(
    (frame) => frame.subtype === "task_progress" && frame.task_id === rowId && frame.summary === GONE,
  ).length;
}

const SEEN_BY_WATCH = "outcome=interrupted_exit_seen_by_watch";
const SEEN_BY_STOP = "outcome=interrupted_exit_seen_by_stop";

/** A command `agy` was still running in the foreground when the person interrupted the turn; its row. */
function interrupted(scene: Scene, callId: string): string {
  beginCommand(scene, { id: callId, step: STEP_A, command: SLEEP });
  const row = rowsOf(scene, callId)[0] ?? "";
  scene.drawer.endTurn(TURN_CANCELLED);
  return row;
}

/** `agy` says, after the turn, how the call ended. */
function reportedLate(scene: Scene, callId: string, status: "completed" | "failed" | "cancelled"): void {
  scene.drawer.onAcpUpdateOutsideTurn({ sessionUpdate: "tool_call_update", toolCallId: callId, status });
}

/** Longer than the settle wait of no length the scene's drawer is given, so what a settled watch does was done. */
const SETTLED_MS = 10;

async function watchSettled(): Promise<void> {
  const until = Date.now() + SETTLED_MS;
  await waitUntil(() => Date.now() >= until, "the watch's settle wait");
}

test("an interrupted command is watched by the launch it was bound to, and its row is retired once, with no terminal status, when the launch is seen gone", async () => {
  const scene = sceneOf();
  const row = interrupted(scene, "call-a");
  expect([...scene.watches.keys()]).toEqual([launchToken(scene, STEP_A)]);
  expect(endsOf(scene, row)).toEqual([]);
  expect(listedRows(scene)).toEqual([row]);

  scene.watches.get(launchToken(scene, STEP_A))?.resolve(true);
  await waitUntil(() => listedRows(scene).length === 0, "the row's retirement");
  // How it ended was not reported, so no terminal status is claimed for it.
  expect(endsOf(scene, row)).toEqual([]);
  expect(toldGone(scene, row)).toBe(1);
  expect(scene.drawer.lifecycleOfRow(row)).toMatchObject({ phase: "ended" });
  expect(scene.logs.filter((line) => line.includes(SEEN_BY_WATCH))).toHaveLength(1);

  // What `agy` says of it afterwards adds no end and brings no row back.
  reportedLate(scene, "call-a", "cancelled");
  expect(endsOf(scene, row)).toEqual([]);
  expect(toldGone(scene, row)).toBe(1);
  expect(listedRows(scene)).toEqual([]);
});

test.each([
  { said: "completed", reads: "completed" },
  { said: "failed", reads: "failed" },
  { said: "cancelled", reads: "stopped" },
] as const)(
  "agy's own $said for an interrupted command is its one end, and the launch seen gone after adds none",
  async ({ said, reads }) => {
    const scene = sceneOf();
    const row = interrupted(scene, "call-a");
    reportedLate(scene, "call-a", said);
    expect(endsOf(scene, row)).toEqual([reads]);

    scene.watches.get(launchToken(scene, STEP_A))?.resolve(true);
    await watchSettled();
    expect(endsOf(scene, row)).toEqual([reads]);
    expect(scene.logs.some((line) => line.includes(SEEN_BY_WATCH))).toBe(false);
  },
);

test("a watch that ends with its connection, nothing seen, tells the row no end", async () => {
  const scene = sceneOf();
  const row = interrupted(scene, "call-a");
  scene.watches.get(launchToken(scene, STEP_A))?.resolve(false);
  await watchSettled();
  expect(endsOf(scene, row)).toEqual([]);
  expect(listedRows(scene)).toEqual([row]);
  expect(scene.drawer.lifecycleOfRow(row)).toMatchObject({ phase: "unconfirmed" });
});

test("a launch seen gone after its drawer closed draws nothing", async () => {
  const scene = sceneOf();
  const row = interrupted(scene, "call-a");
  scene.drawer.close();
  const drawn = scene.frames.length;
  scene.watches.get(launchToken(scene, STEP_A))?.resolve(true);
  await watchSettled();
  expect(endsOf(scene, row)).toEqual([]);
  expect(scene.frames).toHaveLength(drawn);
});

test("with no witness to watch its launch, an interrupted command stays listed until agy reports it", () => {
  const scene = sceneOf({ isWitnessed: false });
  const row = interrupted(scene, "call-a");
  expect(scene.watches.size).toBe(0);
  expect(endsOf(scene, row)).toEqual([]);
  expect(listedRows(scene)).toEqual([row]);
  reportedLate(scene, "call-a", "failed");
  expect(endsOf(scene, row)).toEqual(["failed"]);
});

test("only the command the interrupt left unconfirmed is watched: a task agy had released is not", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  scene.drawer.endTurn(TURN_CANCELLED);
  // The released task was no part of the turn; the open call was.
  expect([...scene.watches.keys()]).toEqual([launchToken(scene, STEP_B)]);
});

test("a stop that finds an interrupted command's launch gone retires its row, once, as no longer running, and the watch seeing it after adds nothing", async () => {
  const scene = sceneOf();
  const row = interrupted(scene, "call-a");
  expect(scene.drawer.endUnconfirmedTask("call-a")).toBe(true);
  // The stop signalled nothing, so the row is not called stopped.
  expect(endsOf(scene, row)).toEqual([]);
  expect(toldGone(scene, row)).toBe(1);
  expect(listedRows(scene)).toEqual([]);
  expect(scene.logs.filter((line) => line.includes(SEEN_BY_STOP))).toHaveLength(1);

  expect(scene.drawer.endUnconfirmedTask("call-a")).toBe(false);
  scene.watches.get(launchToken(scene, STEP_A))?.resolve(true);
  await watchSettled();
  expect(endsOf(scene, row)).toEqual([]);
  expect(toldGone(scene, row)).toBe(1);
  expect(scene.logs.some((line) => line.includes(SEEN_BY_WATCH))).toBe(false);
});

test("a stop that finds the launch gone ends no row but an interrupted command's: any other waits for agy's word", () => {
  const scene = sceneOf();
  // One command `agy` left running, and one still in the foreground of an open turn.
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  const releasedRow = rowsOf(scene, taskName(STEP_A))[0] ?? "";
  const foregroundRow = rowsOf(scene, "call-b")[0] ?? "";

  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  expect(scene.drawer.endUnconfirmedTask("call-b")).toBe(false);
  expect(endsOf(scene, releasedRow)).toEqual([]);
  expect(endsOf(scene, foregroundRow)).toEqual([]);

  // Each ends with what `agy` says it did.
  scene.drawer.completeExternalTask(taskName(STEP_A), { status: "completed", summary: "exit 0" });
  answerCall(scene, { id: "call-b", text: "exit 2", status: "failed" });
  expect(endsOf(scene, releasedRow)).toEqual(["completed"]);
  expect(endsOf(scene, foregroundRow)).toEqual(["failed"]);
});

test("an interrupted command whose id names two launches is not watched by the id Desktop knows it by", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: "done" });
  // `agy` uses the id again, which Desktop knows by `call-a_r2`, and another call of its own bears that very id.
  beginCommand(scene, { id: "call-a", step: STEP_B, command: SLEEP });
  beginCommand(scene, { id: "call-a_r2", step: STEP_C, command: SLEEP });
  scene.drawer.endTurn(TURN_CANCELLED);
  // Only the call whose id names one launch is watched, by that launch; nothing is watched for the other.
  expect([...scene.watches.keys()]).toEqual([launchToken(scene, STEP_C)]);
});
