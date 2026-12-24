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
  sceneOf,
  TURN_CANCELLED,
  TURN_END,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";
import { announce, launchToken } from "./_acp-task-lifecycle-witness.ts";

/*
 * What a command takes by its call's id once its turn ended over its open call before `agy` named its task, by an
 * interrupt or by itself. `agy` may use the id again once the turn is over, and its hook records that use's launch
 * under the id before the drawer is told of the use. So the command takes only what the id held as its turn ended:
 * a wrong row here lets Desktop's Stop of it end the next command `agy` runs under the same id. Through the drawer
 * and a real witness folder, written as the hook writes it (`_acp-task-lifecycle-witness.ts`).
 */

afterAll(endOwned);

const REUSED = "call-x";

/** How the turn ends over the open call, and where that leaves the call's invocation: no end of it was seen. */
const TURN_ENDS = [
  { ended: "was interrupted", end: TURN_CANCELLED, phase: "unconfirmed" },
  { ended: "ended by itself", end: TURN_END, phase: "unconfirmed" },
] as const;

/** The row Desktop was shown for a tool use. */
function rowOf(scene: Scene, toolUseId: string): string {
  return rowsOf(scene, toolUseId)[0] ?? "";
}

function begun(scene: Scene, step: number): void {
  beginCommand(scene, { id: REUSED, step, command: SLEEP, isAnnounced: false });
}

test("only a launch known at turn end can authorize Stop; a later announcement cannot retarget the row", () => {
  for (const { ended, end, phase } of TURN_ENDS) {
    for (const [timing, known, step, named] of [
      ["witnessed while running", true, STEP_B, STEP_A],
      ["own launch announced late", false, STEP_A, STEP_A],
      ["next use announced late", false, STEP_B, STEP_B],
    ] as const) {
      const label = `${ended}; ${timing}`;
      const scene = sceneOf();
      beginCommand(scene, { id: REUSED, step: STEP_A, command: SLEEP, isAnnounced: known });
      const row = rowOf(scene, REUSED);
      scene.drawer.endTurn(end);
      let launch: string | undefined;
      let alias: string | undefined;
      if (known) {
        launch = launchToken(scene, STEP_A);
        alias = taskName(STEP_A);
      }
      expect(endsOf(scene, row), label).toEqual([]);
      expect(listedRows(scene), label).toEqual([row]);
      expect(scene.drawer.lifecycleOfRow(row), label).toMatchObject({ phase, launch });
      expect(scene.drawer.taskToStop(row), label).toMatchObject({ launch });

      announce(scene, { names: [REUSED, taskName(step)], step });
      expect(scene.drawer.taskToStop(row), label).toMatchObject({ launch });
      scene.drawer.beginTurn({ model: "gem", isSilent: false });
      tellTask(scene, { step: named });
      const record = scene.drawer.lifecycleOfRow(row);
      expect(record, label).toMatchObject({ alias, launch, ...(!known && { phase }) });
      expect(scene.drawer.taskToStop(row), label).toMatchObject({ launch });
      begun(scene, STEP_B);
      expect(scene.drawer.taskToStop(row), label).toMatchObject({ launch });
    }
  }
});

test("a command never witnessed stays listed until agy reports its own end", () => {
  for (const { ended, end } of TURN_ENDS) {
    const scene = sceneOf();
    begun(scene, STEP_A);
    const row = rowOf(scene, REUSED);
    scene.drawer.endTurn(end);
    expect(endsOf(scene, row), ended).toEqual([]);
    expect(listedRows(scene), ended).toEqual([row]);
    expect(scene.drawer.taskToStop(row), ended).toMatchObject({ launch: undefined });
    scene.drawer.onUpdateOutsideTurn({
      sessionUpdate: "tool_call_update",
      toolCallId: REUSED,
      status: "completed",
    });
    expect(endsOf(scene, row), ended).toEqual(["completed"]);
    expect(listedRows(scene), ended).toEqual([]);
  }
});

test("no answer on a reserved but ambiguous id settles either use or grants Stop", () => {
  for (const { status, text } of [
    { status: "completed", text: leftRunningText(STEP_A, SLEEP) },
    { status: "completed", text: "done" },
    { status: "failed", text: "failed" },
    { status: "cancelled", text: "cancelled" },
  ] as const) {
    const answer = `${status}: ${text}`;
    const scene = sceneOf();
    begun(scene, STEP_A);
    const first = rowOf(scene, REUSED);
    scene.drawer.endTurn(TURN_CANCELLED);
    announce(scene, { names: [REUSED, taskName(STEP_A)], step: STEP_A });
    scene.drawer.beginTurn({ model: "gem", isSilent: false });
    begun(scene, STEP_B);
    const next = rowOf(scene, `${REUSED}_r2`);
    announce(scene, { names: [REUSED, taskName(STEP_B)], step: STEP_B });

    const before = scene.frames.length;
    answerCall(scene, { id: REUSED, text, status });
    expect(scene.frames.slice(before), answer).toEqual([]);
    expect(scene.drawer.taskToStop(first), answer).toMatchObject({ launch: undefined });
    expect(scene.drawer.taskToStop(next), answer).toMatchObject({ launch: undefined });
    scene.drawer.endTurn(TURN_END);
    expect(listedRows(scene), answer).toEqual([first, next]);
  }
});
