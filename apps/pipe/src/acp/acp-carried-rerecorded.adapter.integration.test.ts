import { afterAll, expect, test } from "bun:test";
import { LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, SERVE } from "./_acp-carried-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * A row that nothing could record and that then ended is over: a row shown later under its id is a new row, and what
 * is not recorded of it is said as it was of the first. With the real witnesses, hook, shims, leases, folders and
 * shells.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const NOW = {
  rowId: ROW,
  toolUseId: "call-a",
  launchName: "call-a",
  launch: undefined,
  taskType: "local_bash",
  isBackgrounded: true,
  description: SERVE,
} as const;

test("a row no record could be kept of is said again when, after it ended, one of its id is shown and not recorded either", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const witness = translator.connect();
    // Where the folder keeps its rows is now a file: no row's record can be put there.
    await Bun.$`rm -rf ${witness.dir}/rows`.quiet();
    await Bun.write(`${witness.dir}/rows`, "");
    await world.serve(witness, { callId: "call-a", rowId: ROW });
    const saidNotRecorded = (): number =>
      translator.lines.filter((line) => line.includes("a row is not recorded")).length;
    witness.noteRow?.(NOW);
    expect(saidNotRecorded()).toBe(1);
    witness.noteRowEnded?.(ROW);
    witness.noteRow?.(NOW);

    expect(saidNotRecorded()).toBe(2);
    witness.close();
  });
});
