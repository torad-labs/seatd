import { afterAll, expect, test } from "bun:test";
import { LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld } from "./_acp-carried-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * A row recorded before its invocation was bound to any launch is stopped through the launch recorded under its
 * call's own id, once its connection has closed: the row is that launch's by the name it waits under, and a Stop of it
 * ends the command it is of. With the real witnesses, hook, shims, leases, folders and shells.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const CALL = "call-a";

test("a row bound to no launch is stopped through the launch recorded under its call's id", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    const witness = translator.connect();
    const shell = await world.serve(witness, { callId: CALL, rowId: ROW, isBound: false });
    witness.close();

    expect(await translator.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
    await shell.exited;
    expect(shell.signalCode).toBe("SIGTERM");
  });
});
