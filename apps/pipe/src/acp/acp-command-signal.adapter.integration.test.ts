import { afterAll, expect, test } from "bun:test";
import { hostProcesses, hostSignals } from "../composition/platform.ts";
import { ROW } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, servingIn } from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";

import { endOwned } from "./_acp-owned-processes.ts";

/*
 * What the host itself answers of a group that is gone, read through the one table that reads it
 * (`ProcessSignals.groupPresenceOf`, @seatd/host), and what a stop then says of such a command through the real witness, hook, shim
 * and a real shell: that it is no longer running, with nothing recorded as signalled.
 */

afterAll(endOwned);

test("a stop of a command whose group has ended says it is no longer running and leaves no record of a signal", async () => {
  await inCarriedWorld(async (world) => {
    const { witness, shell } = await servingIn(world, {
      session: { id: "session-a", launcher: undefined },
      rowId: ROW,
    });
    shell.kill("SIGKILL");
    await shell.exited;
    expect(hostSignals().groupPresenceOf(shell.pid)).toBe("gone");
    const launches = stopsUnder({
      witnessDir: witness.dir,
      facts: hostProcesses,
      log: (): void => undefined,
    });
    expect(await stopNamed(launches, "call-a")).toEqual({ outcome: "none" });
    const marks = await Array.fromAsync(new Bun.Glob("signalled/*").scan({ cwd: witness.dir }));
    expect(marks).toEqual([]);
    launches.close();
  });
});
