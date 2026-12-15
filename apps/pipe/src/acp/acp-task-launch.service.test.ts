import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  leftRunningText,
  rowsOf,
  type Scene,
  SLEEP,
  STEP_A,
  STEP_B,
  STEP_C,
  sceneOf,
  TURN_CANCELLED,
  TURN_END,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";
import { announce, launchToken } from "./_acp-task-lifecycle-witness.ts";

/*
 * Which invocation a witnessed launch is. A launch is recorded under names (`agy`'s id for the call, and the task it
 * makes of the call's step), and `agy` may use an id again: the launch is the invocation's that the names meant when
 * it was witnessed, and a later use of the id is never given it, by the id or by the task's name. A wrong row here
 * lets Desktop's Stop of one command signal another that is still running. The witness is a real folder, written as
 * the hook writes it (`_acp-task-lifecycle-witness.ts`).
 */

afterAll(endOwned);

const REUSED = "call-x";
/** The face the second use of the id is shown under. */
const SECOND_USE = `${REUSED}_r2`;

/** The one row Desktop was shown for a tool use. */
function rowOf(scene: Scene, toolUseId: string): string {
  return rowsOf(scene, toolUseId)[0] ?? "";
}

/** The hook records the launch of the call made at `step`, under the id and under the task of that step. */
function witnessed(scene: Scene, step: number): void {
  announce(scene, { names: [REUSED, taskName(step)], step });
}

/** `agy` begins a use of the id whose hook has recorded nothing yet. */
function begun(scene: Scene, step: number): void {
  beginCommand(scene, { id: REUSED, step, command: SLEEP, isAnnounced: false });
}

function conflictsOf(scene: Scene, use: number): number {
  return scene.logs.filter(
    (line) => line.includes(`task=${REUSED}#${use} `) && line.includes("outcome=launch_binding_conflict"),
  ).length;
}

/** When the first use's launch was witnessed, among what `agy` said of the first use. */
const FIRST_LAUNCH_WITNESSED: readonly {
  readonly when: string;
  first(scene: Scene): void;
}[] = [
  {
    when: "before the first use's last word, with no word of it between",
    first: (scene: Scene): void => {
      begun(scene, STEP_A);
      witnessed(scene, STEP_A);
      answerCall(scene, { id: REUSED, text: "done" });
    },
  },
  {
    when: "after the first use's last word, before the id is used again",
    first: (scene: Scene): void => {
      begun(scene, STEP_A);
      answerCall(scene, { id: REUSED, text: "done" });
      witnessed(scene, STEP_A);
    },
  },
];

/** How the second use comes by the name of the first step's task. */
const FIRST_TASK_NAMED: readonly { readonly by: string; named(scene: Scene): void }[] = [
  {
    by: "its own result",
    named: (scene: Scene): void => answerCall(scene, { id: REUSED, text: leftRunningText(STEP_A, SLEEP) }),
  },
  { by: "agy's transcript", named: (scene: Scene): void => tellTask(scene, { step: STEP_A }) },
];

test.each(
  FIRST_LAUNCH_WITNESSED.flatMap((witnessing) =>
    FIRST_TASK_NAMED.map((naming) => ({ ...witnessing, ...naming })),
  ),
)(
  "a second use of a call id given the first use's task by $by is bound to no launch, the first one witnessed $when",
  ({ first, named }) => {
    const scene = sceneOf();
    first(scene);

    // The id is used again, with no launch of its own, and is said to be the task of the first use's step.
    begun(scene, STEP_B);
    named(scene);

    const taskRow = rowOf(scene, taskName(STEP_A));
    expect(scene.drawer.lifecycleOfRow(taskRow)).toMatchObject({ callId: REUSED, sequence: 2 });
    expect(scene.drawer.taskToStop(taskRow)).toMatchObject({ kind: "command", launch: "conflict" });
    expect(conflictsOf(scene, 2)).toBe(1);
    // Nothing said afterwards gives it the launch: not the witness asked again, and not a launch of its own step.
    witnessed(scene, STEP_B);
    expect(scene.drawer.taskToStop(taskRow)).toMatchObject({ kind: "command", launch: "conflict" });
  },
);

test("a launch witnessed after a call's last word is kept for that call when its id is used again, and the later use is still bound to its own", () => {
  const scene = sceneOf();
  begun(scene, STEP_A);
  answerCall(scene, { id: REUSED, text: "done" });
  witnessed(scene, STEP_A);

  begun(scene, STEP_B);
  expect(
    scene.logs.filter(
      (line) => line.includes(`task=${REUSED}#1 `) && line.includes("outcome=launch_kept_for_earlier_use"),
    ),
  ).toHaveLength(1);
  expect(scene.drawer.taskToStop(rowOf(scene, SECOND_USE))).toMatchObject({ launch: undefined });

  // The second use's own launch is witnessed at its own step, and `agy` leaves it running as that step's task.
  witnessed(scene, STEP_B);
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_B, SLEEP) });
  expect(scene.drawer.taskToStop(rowOf(scene, taskName(STEP_B)))).toMatchObject({
    launch: launchToken(scene, STEP_B),
  });
});

test("a launch witnessed after a call id was used again, when nothing was recorded under the id before, is the later use's by its task's name", () => {
  const scene = sceneOf();
  begun(scene, STEP_A);
  answerCall(scene, { id: REUSED, text: "done" });
  begun(scene, STEP_B);

  witnessed(scene, STEP_B);
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_B, SLEEP) });
  expect(scene.drawer.taskToStop(rowOf(scene, taskName(STEP_B)))).toMatchObject({
    launch: launchToken(scene, STEP_B),
  });
});

test("a use of a call id that finds more than one launch under the id, while an earlier use holds none, is bound to none for good", () => {
  const scene = sceneOf();
  begun(scene, STEP_A);
  answerCall(scene, { id: REUSED, text: "done" });
  // Two launches are recorded under the id before the second use is known of: which is the first use's, nothing says.
  witnessed(scene, STEP_A);
  witnessed(scene, STEP_B);

  begun(scene, STEP_B);
  expect(scene.drawer.taskToStop(rowOf(scene, SECOND_USE))).toMatchObject({ launch: "conflict" });
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_B, SLEEP) });
  expect(scene.drawer.taskToStop(rowOf(scene, taskName(STEP_B)))).toMatchObject({ launch: "conflict" });
  expect(conflictsOf(scene, 2)).toBe(1);
});

test("a third use of a call id is bound by its task's name when each earlier use holds a launch of its own", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: REUSED, step: STEP_A, command: SLEEP });
  answerCall(scene, { id: REUSED, text: "done" });
  beginCommand(scene, { id: REUSED, step: STEP_B, command: SLEEP });
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_B, SLEEP) });

  beginCommand(scene, { id: REUSED, step: STEP_C, command: SLEEP });
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_C, SLEEP) });
  expect(scene.drawer.taskToStop(rowOf(scene, taskName(STEP_B)))).toMatchObject({
    launch: launchToken(scene, STEP_B),
  });
  expect(scene.drawer.taskToStop(rowOf(scene, taskName(STEP_C)))).toMatchObject({
    launch: launchToken(scene, STEP_C),
  });
});

/** The first use holds its launch and its turn is interrupted under it, so its row stays; the id is then used again. */
function interruptedThenUsedAgain(scene: Scene): string {
  beginCommand(scene, { id: REUSED, step: STEP_A, command: SLEEP });
  const firstRow = rowOf(scene, REUSED);
  scene.drawer.endTurn(TURN_CANCELLED);
  scene.drawer.beginTurn({ model: "gem", isSilent: false });
  begun(scene, STEP_B);
  return firstRow;
}

test("a second use's result that names the task of a launch the first use still holds shows no task, and the first use keeps its launch", () => {
  const scene = sceneOf();
  const firstRow = interruptedThenUsedAgain(scene);

  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_A, SLEEP) });
  expect(rowsOf(scene, taskName(STEP_A))).toEqual([]);
  expect(
    scene.logs.filter(
      (line) =>
        line.includes(`task=${REUSED}#2 `) && line.includes("outcome=task_refused_witnessed_for_another"),
    ),
  ).toHaveLength(1);
  expect(scene.drawer.taskToStop(firstRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
});

test("a task agy's transcript tells of is tied to the use of its call that holds its launch, not to the newest use of the call's id", () => {
  const scene = sceneOf();
  const firstRow = interruptedThenUsedAgain(scene);

  tellTask(scene, { step: STEP_A });
  const taskRow = rowOf(scene, taskName(STEP_A));
  expect(scene.drawer.lifecycleOfRow(taskRow)).toMatchObject({ callId: REUSED, sequence: 1 });
  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
  expect(scene.drawer.taskToStop(firstRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
  expect(scene.drawer.taskToStop(rowOf(scene, SECOND_USE))).toMatchObject({ launch: undefined });
});

test("a call left open when its turn ends holds the launch witnessed under its id: a later use that names its task takes nothing from it", () => {
  const scene = sceneOf();
  begun(scene, STEP_A);
  const firstRow = rowOf(scene, REUSED);
  witnessed(scene, STEP_A);
  scene.drawer.endTurn(TURN_END);
  scene.drawer.beginTurn({ model: "gem", isSilent: false });

  begun(scene, STEP_B);
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_A, SLEEP) });
  expect(rowsOf(scene, taskName(STEP_A))).toEqual([]);
  expect(scene.drawer.taskToStop(firstRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
});

test("a launch recorded under a task's name for another call of the connection is not taken by the call agy named as that task: it stays bound to none, and the other call is bound to its own", () => {
  const scene = sceneOf();
  // The call is answered as left running as the task of its step, while no launch is recorded for it.
  beginCommand(scene, { id: "call-waiting", step: STEP_A, command: SLEEP, isAnnounced: false });
  answerCall(scene, { id: "call-waiting", text: leftRunningText(STEP_A, SLEEP) });
  const waitingRow = rowOf(scene, taskName(STEP_A));
  expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: undefined });

  // Another call is drawn, and its hook then records its launch at that very step: under the task's name too.
  beginCommand(scene, { id: "call-other", step: STEP_B, command: SLEEP, isAnnounced: false });
  announce(scene, { names: ["call-other", taskName(STEP_A)], step: STEP_A });

  // The waiting call is asked first: the launch its task's name finds was announced with the other call's id.
  expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: undefined });
  expect(scene.drawer.taskToStop(rowOf(scene, "call-other"))).toMatchObject({
    launch: launchToken(scene, STEP_A),
  });
});
