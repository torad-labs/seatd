import { afterAll, expect, test } from "bun:test";
import { LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, SERVE } from "./_acp-carried-scene.ts";
import { CONVERSATION, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import type { CarriedLaunches } from "./acp-session-deps.types.ts";

/*
 * The names of a command that outlived its connection. `agy`'s transcript goes on across connections and names a
 * task by its name alone, so every name such a command's row has had is an earlier connection's for as long as the
 * translator runs: the id Desktop knew the row by, and each name `agy` gave its invocation, whichever it had last and
 * whether or not the row is still held. A row told its end on its own connection leaves no such name. With the real
 * witnesses, hook, shims, leases, folders and a real shell.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const ENDED = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
/** The task `agy` makes of the call once it leaves the command running. */
const TASK = `${CONVERSATION}/task-${STEP}`;
const NAMES: readonly string[] = ["call-a", TASK, "call-b", "call-c"];

/** Which of the names are an earlier connection's: of a row held now, and of any row that outlived its connection. */
function asked(carried: CarriedLaunches): Record<string, readonly string[]> {
  return {
    held: NAMES.filter((name) => carried.isCarriedName(name)),
    ever: NAMES.filter((name) => carried.wasCarriedName(name)),
  };
}

test("every name a row has had is an earlier connection's once the row outlives its connection, and stays one after the row is forgotten; a row told its end on its own connection leaves none", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const { carried } = first.witnesses;
    const witness = first.connect();
    await world.serve(witness, { callId: "call-a", rowId: ROW });
    const shown = { launch: undefined, taskType: "local_bash", isBackgrounded: true, description: SERVE };
    // `agy` names the invocation by its task: the row is known by that name from now on, and no longer by the call's.
    witness.noteRow?.({ ...shown, rowId: ROW, toolUseId: TASK, launchName: TASK });
    witness.noteRow?.({ ...shown, rowId: ENDED, toolUseId: "call-b", launchName: "call-b" });
    witness.noteRowEnded?.(ENDED);
    const open = asked(carried);
    witness.close();
    const kept = asked(carried);
    // The row is told its end, and nothing of it is held any more.
    carried.forget(ROW);

    expect({ open, kept, rows: carried.rows(), forgotten: asked(carried) }).toEqual({
      open: { held: [], ever: [] },
      kept: { held: [TASK], ever: ["call-a", TASK] },
      rows: [],
      forgotten: { held: [], ever: ["call-a", TASK] },
    });
  });
});

test("the names of a row lost with a connection that had no witness are an earlier connection's too, and nothing is stopped by any of them", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION, isOff: true });
    const { carried } = first.witnesses;
    const rows = first.witnesses.unwitnessed("generation-1");
    const shown = { launch: undefined, taskType: "local_bash", isBackgrounded: true, description: SERVE };
    rows.noteRow({ ...shown, rowId: ROW, toolUseId: "call-a", launchName: "call-a" });
    rows.noteRow({ ...shown, rowId: ROW, toolUseId: TASK, launchName: TASK });
    rows.noteRow({ ...shown, rowId: ENDED, toolUseId: "call-b", launchName: "call-b" });
    rows.noteRowEnded(ENDED);
    const open = asked(carried);
    rows.close();

    expect({ open, lost: asked(carried), stop: await carried.stop(ROW) }).toEqual({
      open: { held: [], ever: [] },
      lost: { held: [TASK], ever: ["call-a", TASK] },
      stop: { outcome: "unidentified" },
    });
  });
});
