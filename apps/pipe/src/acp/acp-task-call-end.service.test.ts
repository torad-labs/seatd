import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  drawTranscriptResult,
  endsOf,
  leftRunningText,
  listedRows,
  rowsOf,
  type Scene,
  SLEEP,
  STEP_A,
  STEP_LATER,
  sceneOf,
  TURN_CANCELLED,
  TURN_END,
  taskName,
} from "./_acp-task-lifecycle-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What ends the row of a command `agy` left running when `agy`'s word on its call is the only word of its end
 * (`endCallLate`, `acp-task-unconfirmed.service.ts`): the row ends once, never on a word that cannot say which command
 * it is of, and never after the drawer has closed. After a Stop of this session signalled the command, its call's word
 * and its task's notice agree: a failure reads stopped, a success completed, and a row the stop was seen to end reads
 * stopped whatever comes after.
 */

afterAll(endOwned);

const GONE = "No longer running; its outcome was not reported.";

/** What `agy` 1.5.32 said on its stream of a command it left running, once that command exited by itself. */
const AGY_EXITED = "Duration: 20s\nCommand exited with code 0.\n\nCommand output:\nprobe-done\n";
/** What `agy` 1.5.32 said on its stream of a command it left running, at once, when the turn was interrupted. */
const AGY_KILLED = "Command was terminated by signal or canceled.\n\nNo output from the command.";

type Said = "completed" | "failed" | "cancelled";

/** The two ways `agy` reports a command it left running: its word on the call, and its notice of the task. */
type SaidBy = "call" | "notice";

/** `agy` begins a command at `step` and answers its call by leaving it running as a task: the task's row. */
function released(scene: Scene, id: string, step: number): string {
  beginCommand(scene, { id, step, command: SLEEP });
  answerCall(scene, { id, text: leftRunningText(step, SLEEP) });
  return rowsOf(scene, taskName(step))[0] ?? "";
}

/** `agy`'s word on the call `id`, between turns. */
function saidOutsideTurn(
  scene: Scene,
  word: { readonly id: string; readonly status: Said; readonly text?: string },
): void {
  scene.drawer.onUpdateOutsideTurn({
    sessionUpdate: "tool_call_update",
    toolCallId: word.id,
    status: word.status,
    ...(word.text !== undefined && {
      content: [{ type: "content", content: { type: "text", text: word.text } }],
    }),
  });
}

/** `agy` reports, by `by`, that the command left running at `STEP_A` by the call `call-a` ended as `said`. */
function reportedBy(scene: Scene, by: SaidBy, said: "failed" | "completed"): void {
  if (by === "call") {
    answerCall(scene, { id: "call-a", text: "exit", status: said });
    return;
  }
  scene.drawer.completeExternalTask(taskName(STEP_A), { status: said, summary: "exit" });
}

/** How often the row was told that it no longer runs, its outcome unreported. */
function toldGone(scene: Scene, rowId: string): number {
  return scene.frames.filter(
    (frame) => frame.subtype === "task_progress" && frame.task_id === rowId && frame.summary === GONE,
  ).length;
}

test.each([
  { said: "failed", by: "call", reads: "stopped" },
  { said: "failed", by: "notice", reads: "stopped" },
  { said: "completed", by: "call", reads: "completed" },
  { said: "completed", by: "notice", reads: "completed" },
] as const)(
  "a row a Stop of this session signalled reads $reads, once, when agy's $said by its $by comes before the stop sees the group gone",
  ({ said, by, reads }) => {
    const scene = sceneOf();
    const row = released(scene, "call-a", STEP_A);
    scene.drawer.noteStopPending(taskName(STEP_A));
    reportedBy(scene, by, said);
    scene.drawer.endStoppedTask(taskName(STEP_A));
    expect(endsOf(scene, row)).toEqual([reads]);
    expect(listedRows(scene)).toEqual([]);

    // The other way `agy` reports it adds no second end.
    reportedBy(scene, "notice", said);
    reportedBy(scene, "call", said);
    expect(endsOf(scene, row)).toEqual([reads]);
  },
);

test("a failure agy says of a row a Stop of this session signalled keeps it listed until the stop sees the group gone", () => {
  const scene = sceneOf();
  const row = released(scene, "call-a", STEP_A);
  scene.drawer.noteStopPending(taskName(STEP_A));
  answerCall(scene, { id: "call-a", text: "exit 143", status: "failed" });
  expect(endsOf(scene, row)).toEqual([]);
  expect(listedRows(scene)).toEqual([row]);
});

test.each([
  { said: "failed", by: "call" },
  { said: "failed", by: "notice" },
  { said: "completed", by: "call" },
  { said: "completed", by: "notice" },
] as const)(
  "a row a Stop of this session signalled reads stopped, once, when the stop sees the group gone before agy's $said by its $by",
  ({ said, by }) => {
    const scene = sceneOf();
    const row = released(scene, "call-a", STEP_A);
    scene.drawer.noteStopPending(taskName(STEP_A));
    scene.drawer.endStoppedTask(taskName(STEP_A));
    reportedBy(scene, by, said);
    expect(endsOf(scene, row)).toEqual(["stopped"]);
    expect(listedRows(scene)).toEqual([]);
  },
);

test("agy's word on a call id two shown commands used ends neither, and agy's notice that names the task ends its own", () => {
  const scene = sceneOf();
  const earlier = released(scene, "call-a", STEP_A);
  scene.drawer.endTurn(TURN_END);
  scene.drawer.beginTurn({ model: "gem", isSilent: false });
  const later = released(scene, "call-a", STEP_LATER);
  expect(later).not.toBe(earlier);
  scene.drawer.endTurn(TURN_END);

  // The word names no task: it may be the end of either command.
  saidOutsideTurn(scene, { id: "call-a", status: "completed", text: "exit 0" });
  expect({ earlier: endsOf(scene, earlier), later: endsOf(scene, later) }).toEqual({
    earlier: [],
    later: [],
  });
  expect(listedRows(scene)).toEqual([earlier, later]);

  scene.drawer.completeExternalTask(taskName(STEP_A), { status: "completed", summary: "exit 0" });
  expect({ earlier: endsOf(scene, earlier), later: endsOf(scene, later) }).toEqual({
    earlier: ["completed"],
    later: [],
  });

  // With one use of the id shown, the word on it is that command's end.
  saidOutsideTurn(scene, { id: "call-a", status: "failed", text: "exit 2" });
  expect({ earlier: endsOf(scene, earlier), later: endsOf(scene, later) }).toEqual({
    earlier: ["completed"],
    later: ["failed"],
  });
  expect(listedRows(scene)).toEqual([]);
});

/** `agy` leaves `call-a` running as a task a stop then finds gone, owed its end; a later turn uses `call-a` again. */
async function owedThenReused(scene: Scene): Promise<{ readonly owed: string; readonly shown: string }> {
  const owed = released(scene, "call-a", STEP_A);
  scene.drawer.endUnconfirmedTask(taskName(STEP_A));
  await waitUntil(() => toldGone(scene, owed) === 1, "the released row's retirement");
  scene.drawer.endTurn(TURN_END);
  scene.drawer.beginTurn({ model: "gem", isSilent: false });
  const shown = released(scene, "call-a", STEP_LATER);
  scene.drawer.endTurn(TURN_END);
  return { owed, shown };
}

test("agy's word on a call id whose older use is owed its end is that use's one end, and the newer use's row stays", async () => {
  const scene = sceneOf();
  const rows = await owedThenReused(scene);
  saidOutsideTurn(scene, { id: "call-a", status: "failed", text: "exit 2" });
  expect({ owed: endsOf(scene, rows.owed), shown: endsOf(scene, rows.shown) }).toEqual({
    owed: ["failed"],
    shown: [],
  });
  expect(listedRows(scene)).toEqual([rows.shown]);
});

test("agy's word on a call id whose older use is owed its end never ends the newer use's running row", async () => {
  const scene = sceneOf();
  const rows = await owedThenReused(scene);
  saidOutsideTurn(scene, { id: "call-a", status: "failed", text: "exit 2" });
  expect(endsOf(scene, rows.shown)).toEqual([]);
  expect(listedRows(scene)).toEqual([rows.shown]);
  // The newer command's own end, said after, is its row's one end.
  saidOutsideTurn(scene, { id: "call-a", status: "completed", text: "exit 0" });
  expect(endsOf(scene, rows.shown)).toEqual(["completed"]);
  expect(endsOf(scene, rows.owed)).toEqual(["failed"]);
});

test("a command a stop found gone, its end owed under its task's name, is told agy's later word on its call as its one end", async () => {
  const scene = sceneOf();
  const row = released(scene, "call-a", STEP_A);
  expect(scene.drawer.endUnconfirmedTask(taskName(STEP_A))).toBe(false);
  await waitUntil(() => toldGone(scene, row) === 1, "the released row's retirement");
  expect(endsOf(scene, row)).toEqual([]);

  saidOutsideTurn(scene, { id: "call-a", status: "failed", text: "exit 2" });
  expect(endsOf(scene, row)).toEqual(["failed"]);
  scene.drawer.completeExternalTask(taskName(STEP_A), { status: "failed", summary: "exit 2" });
  expect(endsOf(scene, row)).toEqual(["failed"]);
  expect(toldGone(scene, row)).toBe(1);
  expect(listedRows(scene)).toEqual([]);
});

test("agy's word on the call of a command it left running draws nothing once the drawer has closed", () => {
  const scene = sceneOf();
  const row = released(scene, "call-a", STEP_A);
  scene.drawer.endTurn(TURN_END);
  scene.drawer.close();
  const drawn = scene.frames.length;
  saidOutsideTurn(scene, { id: "call-a", status: "completed", text: "exit 0" });
  expect(scene.frames).toHaveLength(drawn);
  expect(endsOf(scene, row)).toEqual([]);
});

test("agy's bare cancelled on an interrupted command's call, after a stop saw its group gone, is its one end: stopped", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  const row = rowsOf(scene, "call-a")[0] ?? "";
  scene.drawer.endTurn(TURN_CANCELLED);
  expect(scene.drawer.endUnconfirmedTask("call-a")).toBe(true);
  saidOutsideTurn(scene, { id: "call-a", status: "cancelled" });
  expect(endsOf(scene, row)).toEqual(["stopped"]);
  expect(toldGone(scene, row)).toBe(1);
});

test("agy's terminal word on a call is that call's end: a bare completed with no content ends the row of the command it left running, as completed", () => {
  const scene = sceneOf();
  const row = released(scene, "call-a", STEP_A);
  scene.drawer.onUpdate(
    { sessionUpdate: "tool_call_update", toolCallId: "call-a", status: "completed" },
    "driver",
  );
  expect(endsOf(scene, row)).toEqual(["completed"]);
  expect(listedRows(scene)).toEqual([]);
});

test("as agy 1.5.32 does: a command left running, then its exit said on its call while the turn runs, ends its row once, as completed", () => {
  const scene = sceneOf();
  // `agy` says the call runs, and never says on its stream that it left it running: that is drawn from its transcript.
  beginCommand(scene, { id: "call_14511", step: STEP_A, command: SLEEP });
  scene.drawer.onUpdate(
    { sessionUpdate: "tool_call_update", toolCallId: "call_14511", status: "in_progress" },
    "driver",
  );
  drawTranscriptResult(scene, { id: "call_14511", step: STEP_A });
  const row = rowsOf(scene, taskName(STEP_A))[0] ?? "";
  expect(listedRows(scene)).toEqual([row]);
  answerCall(scene, { id: "call_14511", text: AGY_EXITED });
  expect(endsOf(scene, row)).toEqual(["completed"]);
  expect(listedRows(scene)).toEqual([]);
  scene.drawer.endTurn(TURN_END);
  scene.drawer.completeExternalTask(taskName(STEP_A), { status: "completed", summary: "exit 0" });
  expect(endsOf(scene, row)).toEqual(["completed"]);
});

test("as agy 1.5.32 does: an interrupt kills a command left running and agy says so on its call at once, which ends its row once, as failed", () => {
  const scene = sceneOf();
  const row = released(scene, "call_57880", STEP_A);
  answerCall(scene, { id: "call_57880", text: AGY_KILLED, status: "failed" });
  scene.drawer.endTurn(TURN_CANCELLED);
  expect(endsOf(scene, row)).toEqual(["failed"]);
  expect(listedRows(scene)).toEqual([]);
});
