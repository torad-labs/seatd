import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  leftRunningText,
  resultsOf,
  rowsOf,
  type Scene,
  SLEEP,
  STEP_A,
  STEP_B,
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

test.each(FIRST_LAUNCH_WITNESSED)(
  "a launch witnessed $when cannot bind the reused call, regardless of how its earlier task is named",
  ({ first }) => {
    for (const { by, named } of FIRST_TASK_NAMED) {
      const scene = sceneOf();
      first(scene);

      // The id is used again, with no launch of its own, and is said to be the task of the first use's step.
      begun(scene, STEP_B);
      named(scene);

      const taskRow = rowOf(scene, taskName(STEP_A));
      expect(scene.drawer.lifecycleOfRow(taskRow), by).toMatchObject({ callId: REUSED, sequence: 2 });
      expect(scene.drawer.taskToStop(taskRow), by).toMatchObject({ kind: "command", launch: "conflict" });
      expect(conflictsOf(scene, 2), by).toBe(1);
      // Nothing said afterwards gives it the launch: not the witness asked again, and not a launch of its own step.
      witnessed(scene, STEP_B);
      expect(scene.drawer.taskToStop(taskRow), by).toMatchObject({ kind: "command", launch: "conflict" });
    }
  },
);

test("at reuse, an unbound id can keep one old witness but not resolve two competing launches", () => {
  for (const [label, early, isConflict] of [
    ["no previous launch", [], false],
    ["launch after the first answer", [STEP_A], false],
    ["both witnessed before reuse", [STEP_A, STEP_B], true],
  ] as const) {
    const scene = sceneOf();
    begun(scene, STEP_A);
    answerCall(scene, { id: REUSED, text: "done" });
    for (const step of early) {
      witnessed(scene, step);
    }
    begun(scene, STEP_B);
    const kept = scene.logs.filter(
      (line) => line.includes(`task=${REUSED}#1 `) && line.includes("outcome=launch_kept_for_earlier_use"),
    );
    expect(kept, label).toHaveLength(Number(early.length === 1));
    let launch: string | undefined;
    if (isConflict) {
      launch = "conflict";
    }
    expect(scene.drawer.taskToStop(rowOf(scene, SECOND_USE)), label).toMatchObject({ launch });
    if (!isConflict) {
      witnessed(scene, STEP_B);
    }
    answerCall(scene, { id: REUSED, text: leftRunningText(STEP_B, SLEEP) });
    expect(scene.drawer.taskToStop(rowOf(scene, taskName(STEP_B))), label).toMatchObject({
      launch: launch ?? launchToken(scene, STEP_B),
    });
    expect(conflictsOf(scene, 2), label).toBe(Number(isConflict));
  }
});

test("a late task belongs to the launch held before the turn ended, not a newer use of the id", () => {
  for (const [label, end, source] of [
    ["interrupted, late answer", TURN_CANCELLED, "answer"],
    ["interrupted, transcript", TURN_CANCELLED, "transcript"],
    ["self-ended, late answer", TURN_END, "answer"],
  ] as const) {
    const scene = sceneOf();
    if (end === TURN_END) {
      begun(scene, STEP_A);
      witnessed(scene, STEP_A);
    } else {
      beginCommand(scene, { id: REUSED, step: STEP_A, command: SLEEP });
    }
    const firstRow = rowOf(scene, REUSED);
    scene.drawer.endTurn(end);
    scene.drawer.beginTurn({ model: "gem", isSilent: false });
    begun(scene, STEP_B);
    const answer = { id: REUSED, text: leftRunningText(STEP_A, SLEEP) };
    if (source === "transcript") {
      tellTask(scene, { step: STEP_A });
    } else {
      answerCall(scene, answer);
    }
    const task = taskName(STEP_A);
    const taskRow = rowOf(scene, task);
    const record = scene.drawer.lifecycleOfRow(taskRow);
    expect(record, label).toBe(scene.drawer.lifecycleOfRow(firstRow));
    expect(record, label).toMatchObject({ callId: REUSED, sequence: 1 });
    expect(resultsOf(scene), label).toEqual([REUSED]);
    expect(scene.drawer.taskToStop(taskRow), label).toMatchObject({ launch: launchToken(scene, STEP_A) });
    const callTarget = { transcript: { launch: launchToken(scene, STEP_A) }, answer: { kind: "not_found" } };
    expect(scene.drawer.taskToStop(firstRow), label).toMatchObject(callTarget[source]);
    const next = rowOf(scene, SECOND_USE);
    expect(scene.drawer.taskToStop(next), label).toMatchObject({ launch: undefined });

    scene.drawer.completeExternalTask(task, { status: "completed", summary: "done" });
    answerCall(scene, answer);
    expect(resultsOf(scene), label).toEqual([REUSED]);
    expect(scene.drawer.taskToStop(next), label).toMatchObject({ kind: "command", launch: undefined });
  }
});

test.each([
  { when: "a call the connection has drawn", isDrawn: true },
  { when: "a call the connection never drew", isDrawn: false },
])(
  "a launch recorded under a task's name for $when is never the launch of the call agy named as that task: that call is bound to none for good, and the other call keeps its own",
  ({ isDrawn }) => {
    const scene = sceneOf();
    // The call is answered as left running as the task of its step, while no launch is recorded for it.
    beginCommand(scene, { id: "call-waiting", step: STEP_A, command: SLEEP, isAnnounced: false });
    answerCall(scene, { id: "call-waiting", text: leftRunningText(STEP_A, SLEEP) });
    const waitingRow = rowOf(scene, taskName(STEP_A));
    expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: undefined });

    // Another call's hook then records its launch at that very step: under the task's name too.
    if (isDrawn) {
      beginCommand(scene, { id: "call-other", step: STEP_B, command: SLEEP, isAnnounced: false });
    }
    announce(scene, { names: ["call-other", taskName(STEP_A)], step: STEP_A });

    // The waiting call is asked first: the launch its task's name finds was recorded for the other call.
    expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: "conflict" });
    expect(
      scene.logs.filter(
        (line) => line.includes("task=call-waiting#1 ") && line.includes("outcome=launch_binding_conflict"),
      ),
    ).toHaveLength(1);
    if (!isDrawn) {
      beginCommand(scene, { id: "call-other", step: STEP_B, command: SLEEP, isAnnounced: false });
    }
    expect(scene.drawer.taskToStop(rowOf(scene, "call-other"))).toMatchObject({
      launch: launchToken(scene, STEP_A),
    });
    // A launch recorded for the waiting call itself afterwards gives it nothing back, and takes nothing from the other.
    announce(scene, { names: ["call-waiting", taskName(STEP_B)], step: STEP_B });
    expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: "conflict" });
    expect(scene.drawer.taskToStop(rowOf(scene, "call-other"))).toMatchObject({
      launch: launchToken(scene, STEP_A),
    });
  },
);

test("a use of a call id that begins while an earlier command of the id is still open and bound to none is bound to none for good: a launch then recorded under the id is not known to be either's", () => {
  const scene = sceneOf();
  // The first use is interrupted while no launch of it is recorded: its row stays, and it may yet be announced.
  begun(scene, STEP_A);
  scene.drawer.endTurn(TURN_CANCELLED);
  scene.drawer.beginTurn({ model: "gem", isSilent: false });

  begun(scene, STEP_B);
  expect(scene.drawer.taskToStop(rowOf(scene, SECOND_USE))).toMatchObject({ launch: "conflict" });
  witnessed(scene, STEP_B);
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_B, SLEEP) });
  expect(resultsOf(scene)).toEqual([REUSED]);
  expect(rowsOf(scene, taskName(STEP_B))).toEqual([]);
  expect(scene.drawer.taskToStop(rowOf(scene, SECOND_USE))).toMatchObject({ launch: "conflict" });
  expect(conflictsOf(scene, 2)).toBe(1);
  expect(scene.drawer.taskToStop(rowOf(scene, REUSED))).toMatchObject({ launch: undefined });
});
