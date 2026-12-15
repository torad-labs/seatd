import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { inCarriedWorld, servingIn } from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { deliveryOfFailure } from "./acp-command-signal.policy.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * What the host itself answers a signal to a group that is gone, read as the stop reads it
 * (`acp-command-signal.policy.ts`), and what a stop then says of such a command through the real witness, hook, shim
 * and a real shell: that it is no longer running, with nothing recorded as signalled.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";

test("the host's refusal of a signal to a group that has ended is read as a command that is gone", async () => {
  const child = Bun.spawn(["true"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await child.exited;
  let failure: unknown;
  try {
    // The null signal: the host is asked whether it would deliver one, and nothing is sent.
    process.kill(-child.pid, 0);
  } catch (error: unknown) {
    failure = error;
  }
  expect(deliveryOfFailure(errorCode(failure))).toBe("gone");
});

test("a stop of a command whose group has ended says it is no longer running and leaves no record of a signal", async () => {
  await inCarriedWorld(async (world) => {
    const { witness, shell } = await servingIn(world, {
      session: { id: "session-a", launcher: undefined },
      rowId: ROW,
    });
    shell.kill("SIGKILL");
    await shell.exited;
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
