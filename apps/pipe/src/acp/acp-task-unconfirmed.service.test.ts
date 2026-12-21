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
  STEP_LATER,
  sceneOf,
  TURN_CANCELLED,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";
import { announce, launchToken } from "./_acp-task-lifecycle-witness.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * How the row of a command ends when no end of it was reported, as the drawer tells it: a command whose turn was
 * interrupted from under it, and one `agy` left running that a stop found gone. The interrupt tells a row no end. It
 * ends once: with what `agy` reports, or as a command that no longer runs and whose outcome nobody reported, which is
 * told no terminal status and leaves the list, and is told its end when `agy` reports it after all. Which launch is a
 * command's is read from a real witness folder (`_acp-task-lifecycle-witness.ts`). No shell runs here, so nothing is watched: what the connection's watch does
 * when a command's processes are seen gone is tested over real shells and the host's own process table in
 * `acp-task-unconfirmed.service.integration.test.ts`.
 */

afterAll(endOwned);

const GONE = "No longer running; its outcome was not reported.";

/** How often the row was told that it no longer runs, its outcome unreported. */
function toldGone(scene: Scene, rowId: string): number {
  return scene.frames.filter(
    (frame) => frame.subtype === "task_progress" && frame.task_id === rowId && frame.summary === GONE,
  ).length;
}

const SEEN_BY_STOP = "outcome=interrupted_exit_seen_by_stop";
const RELEASED_SEEN_BY_STOP = "outcome=released_exit_seen_by_stop";
/** The moment `agy` is left to report a command a stop found gone, in the tests that say which came first. */
const SETTLE_MS = 40;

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

test.each([
  { said: "completed", reads: "completed" },
  { said: "failed", reads: "failed" },
  { said: "cancelled", reads: "stopped" },
] as const)(
  "agy's own $said for an interrupted command is its one end, and a stop that finds it gone after adds none",
  ({ said, reads }) => {
    const scene = sceneOf();
    const row = interrupted(scene, "call-a");
    reportedLate(scene, "call-a", said);
    expect(endsOf(scene, row)).toEqual([reads]);

    expect(scene.drawer.endUnconfirmedTask("call-a")).toBe(false);
    expect(endsOf(scene, row)).toEqual([reads]);
    expect(toldGone(scene, row)).toBe(0);
  },
);

test("with no witness to watch its launch, an interrupted command stays listed until agy reports it", () => {
  const scene = sceneOf({ isWitnessed: false });
  const row = interrupted(scene, "call-a");
  expect(endsOf(scene, row)).toEqual([]);
  expect(listedRows(scene)).toEqual([row]);
  reportedLate(scene, "call-a", "failed");
  expect(endsOf(scene, row)).toEqual(["failed"]);
});

test("a stop that finds an interrupted command's launch gone retires its row, once, as no longer running, and agy's later word on its call is its end", () => {
  const scene = sceneOf();
  const row = interrupted(scene, "call-a");
  expect(scene.drawer.endUnconfirmedTask("call-a")).toBe(true);
  // The stop signalled nothing, so the row is not called stopped.
  expect(endsOf(scene, row)).toEqual([]);
  expect(toldGone(scene, row)).toBe(1);
  expect(listedRows(scene)).toEqual([]);
  expect(scene.logs.filter((line) => line.includes(SEEN_BY_STOP))).toHaveLength(1);

  expect(scene.drawer.endUnconfirmedTask("call-a")).toBe(false);
  // What `agy` says of its call afterwards is the command's own outcome: the row's one end, and no row comes back.
  reportedLate(scene, "call-a", "failed");
  expect(endsOf(scene, row)).toEqual(["failed"]);
  reportedLate(scene, "call-a", "completed");
  expect(endsOf(scene, row)).toEqual(["failed"]);
  expect(toldGone(scene, row)).toBe(1);
  expect(listedRows(scene)).toEqual([]);
});

test("a stop that finds an interrupted command gone after its drawer closed draws nothing", () => {
  const scene = sceneOf();
  const row = interrupted(scene, "call-a");
  scene.drawer.close();
  const drawn = scene.frames.length;
  expect(scene.drawer.endUnconfirmedTask("call-a")).toBe(false);
  expect(endsOf(scene, row)).toEqual([]);
  expect(scene.frames).toHaveLength(drawn);
});

/** A command `agy` left running as a task, and one still in the foreground of the open turn: the task's row. */
function releasedBesideForeground(scene: Scene): { readonly released: string; readonly foreground: string } {
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  return { released: rowsOf(scene, taskName(STEP_A))[0] ?? "", foreground: rowsOf(scene, "call-b")[0] ?? "" };
}

test("a released command a stop found gone, of which agy reports nothing within a moment, is told once that it no longer runs and leaves the list, and agy's later report is its one end", async () => {
  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  const rows = releasedBesideForeground(scene);
  expect(listedRows(scene)).toEqual([rows.released]);

  // Nothing ends at the stop itself: `agy` is left its moment to report the command's own outcome.
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  expect(toldGone(scene, rows.released)).toBe(0);
  expect(listedRows(scene)).toEqual([rows.released]);

  await waitUntil(() => listedRows(scene).length === 0, "the released row's retirement");
  expect(endsOf(scene, rows.released)).toEqual([]);
  expect(toldGone(scene, rows.released)).toBe(1);
  expect(scene.logs.filter((line) => line.includes(RELEASED_SEEN_BY_STOP))).toHaveLength(1);
  // The command still in the foreground is no part of it.
  expect(scene.drawer.endUnconfirmedTask("call-b")).toBe(false);
  expect(endsOf(scene, rows.foreground)).toEqual([]);
  expect(toldGone(scene, rows.foreground)).toBe(0);

  // `agy`'s report that comes after is the command's own outcome: the row's one end, and no row comes back.
  const late = { status: "failed", summary: "exit 2" } as const;
  expect(scene.drawer.completeExternalTask(taskName(STEP_A), late)).toBe(true);
  expect(endsOf(scene, rows.released)).toEqual(["failed"]);
  expect(listedRows(scene)).toEqual([]);
  const again = { status: "completed", summary: "exit 0" } as const;
  expect(scene.drawer.completeExternalTask(taskName(STEP_A), again)).toBe(false);
  expect(endsOf(scene, rows.released)).toEqual(["failed"]);
  expect(toldGone(scene, rows.released)).toBe(1);
});

test("agy's own report within that moment is the released command's one end, and the row is told nothing else", async () => {
  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  const rows = releasedBesideForeground(scene);
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  scene.drawer.completeExternalTask(taskName(STEP_A), { status: "failed", summary: "exit 2" });
  expect(endsOf(scene, rows.released)).toEqual(["failed"]);

  await Bun.sleep(SETTLE_MS * 2);
  expect(endsOf(scene, rows.released)).toEqual(["failed"]);
  expect(toldGone(scene, rows.released)).toBe(0);
  expect(scene.logs.some((line) => line.includes(RELEASED_SEEN_BY_STOP))).toBe(false);
});

test("agy's late report ends the row of the command it was made for, after a newer call's result has named its task", async () => {
  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  const rows = releasedBesideForeground(scene);
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  await waitUntil(() => toldGone(scene, rows.released) === 1, "the released row's retirement");
  // A newer call's own result names the ended command's task: the name is tied to that call now, and no row opens.
  beginCommand(scene, { id: "call-c", step: STEP_LATER, command: SLEEP });
  answerCall(scene, { id: "call-c", text: leftRunningText(STEP_A, SLEEP) });
  expect(rowsOf(scene, taskName(STEP_A))).toEqual([rows.released]);

  // The report is the ended command's own outcome: it is that row's one end, told once.
  const late = { status: "failed", summary: "exit 2" } as const;
  expect(scene.drawer.completeExternalTask(taskName(STEP_A), late)).toBe(true);
  expect(endsOf(scene, rows.released)).toEqual(["failed"]);
  const again = { status: "completed", summary: "exit 0" } as const;
  expect(scene.drawer.completeExternalTask(taskName(STEP_A), again)).toBe(false);
  expect(endsOf(scene, rows.released)).toEqual(["failed"]);
});

test("a released command a stop of this session signalled, then found gone, ends once as stopped: agy's report after adds no second end", async () => {
  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  const rows = releasedBesideForeground(scene);
  scene.drawer.noteStopPending(taskName(STEP_A));
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  await waitUntil(() => listedRows(scene).length === 0, "the released row's retirement");
  expect(endsOf(scene, rows.released)).toEqual(["stopped"]);

  const late = { status: "failed", summary: "exit 143" } as const;
  expect(scene.drawer.completeExternalTask(taskName(STEP_A), late)).toBe(false);
  expect(endsOf(scene, rows.released)).toEqual(["stopped"]);
  expect(toldGone(scene, rows.released)).toBe(0);
});

test("a command retired with its outcome unreported is drawn nothing once its drawer has closed, whichever way agy reports it", async () => {
  const stopped = sceneOf();
  const row = interrupted(stopped, "call-a");
  expect(stopped.drawer.endUnconfirmedTask("call-a")).toBe(true);
  stopped.drawer.close();
  const drawnStopped = stopped.frames.length;
  reportedLate(stopped, "call-a", "failed");
  expect(stopped.frames).toHaveLength(drawnStopped);
  expect(endsOf(stopped, row)).toEqual([]);

  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  const rows = releasedBesideForeground(scene);
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  await waitUntil(() => toldGone(scene, rows.released) === 1, "the released row's retirement");
  scene.drawer.close();
  const drawn = scene.frames.length;
  const late = { status: "failed", summary: "exit 2" } as const;
  expect(scene.drawer.completeExternalTask(taskName(STEP_A), late)).toBe(false);
  expect(scene.frames).toHaveLength(drawn);
  expect(endsOf(scene, rows.released)).toEqual([]);
});

test("a released command found gone by a stop draws nothing once its drawer has closed", async () => {
  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  const rows = releasedBesideForeground(scene);
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  scene.drawer.close();
  const drawn = scene.frames.length;
  await Bun.sleep(SETTLE_MS * 2);
  expect(scene.frames).toHaveLength(drawn);
  expect(toldGone(scene, rows.released)).toBe(0);
});

test("a released command's row that passes to another invocation within that moment is not retired on the earlier stop's word", async () => {
  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  // A task `agy`'s transcript told of, which no call could be tied to: it is known by its name alone.
  tellTask(scene, { step: STEP_A });
  const row = rowsOf(scene, taskName(STEP_A))[0] ?? "";
  const before = scene.drawer.lifecycleOfRow(row);
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  // Within the moment a call's own result names the task: the row is that call's invocation's from here.
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP, isAnnounced: false });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  expect(scene.drawer.lifecycleOfRow(row)).not.toBe(before);
  expect(scene.drawer.lifecycleOfRow(row)).toMatchObject({ callId: "call-a", phase: "released" });

  await Bun.sleep(SETTLE_MS * 2);
  expect(toldGone(scene, row)).toBe(0);
  expect(endsOf(scene, row)).toEqual([]);
  expect(listedRows(scene)).toContain(row);
  expect(scene.logs.some((line) => line.includes(RELEASED_SEEN_BY_STOP))).toBe(false);
});

test("a released command whose launch is disputed within that moment is not retired: what the stop saw gone is no longer known to be its command", async () => {
  const scene = sceneOf({ stopSettleMs: SETTLE_MS });
  const rows = releasedBesideForeground(scene);
  expect(scene.drawer.lifecycleOfRow(rows.released)).toMatchObject({ launch: launchToken(scene, STEP_A) });
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  // Within the moment the witness records a second launch under the call's own id and the task's name, and the row's
  // launch is asked again: neither name is one launch's, so the row is bound to none from here.
  announce(scene, { names: ["call-a", taskName(STEP_A)], step: STEP_LATER });
  scene.drawer.taskToStop(rows.released);
  expect(scene.drawer.lifecycleOfRow(rows.released)).toMatchObject({ launch: "conflict" });

  await Bun.sleep(SETTLE_MS * 2);
  expect(toldGone(scene, rows.released)).toBe(0);
  expect(endsOf(scene, rows.released)).toEqual([]);
  expect(listedRows(scene)).toEqual([rows.released]);
  expect(scene.logs.some((line) => line.includes(RELEASED_SEEN_BY_STOP))).toBe(false);
});
