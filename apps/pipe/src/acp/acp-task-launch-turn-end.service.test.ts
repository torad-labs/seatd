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

/** What the launch recorded under the id after the turn's end was announced as. */
const LATE_LAUNCHES = [
  { as: "the id's next use's, at that use's step", step: STEP_B },
  { as: "its own, readable only now", step: STEP_A },
] as const;

/** The one row Desktop was shown for a tool use. */
function rowOf(scene: Scene, toolUseId: string): string {
  return rowsOf(scene, toolUseId)[0] ?? "";
}

/** `agy` begins a use of the id whose hook has recorded nothing yet. */
function begun(scene: Scene, step: number): void {
  beginCommand(scene, { id: REUSED, step, command: SLEEP, isAnnounced: false });
}

test.each(TURN_ENDS.flatMap((turn) => LATE_LAUNCHES.map((late) => ({ ...turn, ...late }))))(
  "a launch first recorded under a call's id after the call's turn $ended, $as, is never that command's: its Stop names no launch, and no task the witness names by that id is tied to it",
  ({ end, phase, step }) => {
    const scene = sceneOf();
    begun(scene, STEP_A);
    const row = rowOf(scene, REUSED);
    scene.drawer.endTurn(end);
    expect(scene.drawer.lifecycleOfRow(row)).toMatchObject({ phase, launch: undefined });

    // The hook is asked under the id before the drawer is told of any other use of it.
    announce(scene, { names: [REUSED, taskName(step)], step });
    expect(scene.drawer.taskToStop(row)).toMatchObject({ launch: undefined });

    // `agy`'s transcript then tells of the task that launch was announced as. The witness names the id for it, and
    // the id's only use drawn here is the one whose turn is over: the task is not tied to it.
    scene.drawer.beginTurn({ model: "gem", isSilent: false });
    tellTask(scene, { step });
    expect(scene.drawer.lifecycleOfRow(row)).toMatchObject({ phase, launch: undefined });
    expect(scene.drawer.lifecycleOfRow(row)?.alias).toBeUndefined();
    expect(scene.drawer.taskToStop(row)).toMatchObject({ launch: undefined });

    // And once the id's next use is drawn.
    begun(scene, STEP_B);
    expect(scene.drawer.taskToStop(row)).toMatchObject({ launch: undefined });
  },
);

test.each(TURN_ENDS)(
  "a command whose launch was recorded when its turn $ended keeps it: its Stop names that launch whatever its call's id finds afterwards, and its own task is still tied to it",
  ({ end, phase }) => {
    const scene = sceneOf();
    beginCommand(scene, { id: REUSED, step: STEP_A, command: SLEEP });
    const row = rowOf(scene, REUSED);
    scene.drawer.endTurn(end);
    expect(scene.drawer.lifecycleOfRow(row)).toMatchObject({ phase });
    expect(scene.drawer.taskToStop(row)).toMatchObject({ launch: launchToken(scene, STEP_A) });

    // The id's next use is announced by the hook, before the drawer is told of it.
    announce(scene, { names: [REUSED, taskName(STEP_B)], step: STEP_B });
    expect(scene.drawer.taskToStop(row)).toMatchObject({ launch: launchToken(scene, STEP_A) });

    // The transcript tells of the task its own launch was announced as: it holds that launch, so the task is its.
    scene.drawer.beginTurn({ model: "gem", isSilent: false });
    tellTask(scene, { step: STEP_A });
    expect(scene.drawer.lifecycleOfRow(row)).toMatchObject({
      alias: taskName(STEP_A),
      launch: launchToken(scene, STEP_A),
    });
  },
);

test.each(TURN_ENDS)(
  "a command whose turn $ended with no launch recorded stays listed with no end, ends with what agy reports of it, and leaves the list",
  ({ end }) => {
    const scene = sceneOf();
    begun(scene, STEP_A);
    const row = rowOf(scene, REUSED);
    scene.drawer.endTurn(end);
    expect(endsOf(scene, row)).toEqual([]);
    expect(listedRows(scene)).toEqual([row]);

    scene.drawer.onAcpUpdateOutsideTurn({
      sessionUpdate: "tool_call_update",
      toolCallId: REUSED,
      status: "completed",
    });
    expect(endsOf(scene, row)).toEqual(["completed"]);
    expect(listedRows(scene)).toEqual([]);
  },
);

test.each([
  { status: "completed", text: leftRunningText(STEP_A, SLEEP) },
  { status: "completed", text: "done" },
  { status: "failed", text: "failed" },
  { status: "cancelled", text: "cancelled" },
] as const)(
  "a reservation alone cannot settle either open use or grant Stop on a $status answer: $text",
  ({ status, text }) => {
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
    expect(scene.frames.slice(before)).toEqual([]);
    expect(scene.drawer.taskToStop(first)).toMatchObject({ launch: undefined });
    expect(scene.drawer.taskToStop(next)).toMatchObject({ launch: undefined });
    scene.drawer.endTurn(TURN_END);
    expect(listedRows(scene)).toEqual([first, next]);
  },
);
