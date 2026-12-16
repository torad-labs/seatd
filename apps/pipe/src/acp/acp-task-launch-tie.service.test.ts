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
  sceneOf,
  taskName,
} from "./_acp-task-lifecycle-scene.ts";
import { announce, launchToken } from "./_acp-task-lifecycle-witness.ts";

/*
 * Which use of a call id a launch found under that id is. The id does not say: `agy` may use it again, and its hook
 * records the next use's launch under it before the drawer is told of that use. Once `agy` has named a use's task,
 * the launch must have been announced as that task (the step the hook was asked at) to be the use's; a wrong row
 * here lets Desktop's Stop of a waiting command end one Desktop was never shown. Through the drawer and a real
 * witness folder, written as the hook writes it (`_acp-task-lifecycle-witness.ts`).
 */

afterAll(endOwned);

const REUSED = "call-x";

/** The one row Desktop was shown for a tool use. */
function rowOf(scene: Scene, toolUseId: string): string {
  return rowsOf(scene, toolUseId)[0] ?? "";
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

test.each([
  { as: "the task of another step, the id's next use's", names: [REUSED, taskName(STEP_B)] },
  { as: "no task", names: [REUSED] },
])(
  "a launch recorded under a call's id as $as, after agy named the call's task, is not that call's: its Stop names no launch, before the id's next use is drawn and after",
  ({ names }) => {
    const scene = sceneOf();
    // The first use is answered as left running as the task of its step. No launch of it was recorded.
    begun(scene, STEP_A);
    answerCall(scene, { id: REUSED, text: leftRunningText(STEP_A, SLEEP) });
    const waitingRow = rowOf(scene, taskName(STEP_A));
    expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: undefined });

    // The hook is then asked under the same id, before `agy` has drawn any other use of it: the id alone is all
    // that says the launch could be the waiting use's, and the id does not say which use.
    announce(scene, { names, step: STEP_B });
    expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: undefined });
    expect(conflictsOf(scene, 1)).toBe(0);

    begun(scene, STEP_B);
    expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: undefined });
  },
);

test("a launch recorded under a call's id after agy named the call's task, as that very task, is the call's: its Stop names that launch", () => {
  const scene = sceneOf();
  begun(scene, STEP_A);
  answerCall(scene, { id: REUSED, text: leftRunningText(STEP_A, SLEEP) });
  const waitingRow = rowOf(scene, taskName(STEP_A));
  expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: undefined });

  // The use's own launch, recorded late: under its id and as the task `agy` named it.
  announce(scene, { names: [REUSED, taskName(STEP_A)], step: STEP_A });
  expect(scene.drawer.taskToStop(waitingRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
});
