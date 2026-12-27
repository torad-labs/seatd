import { expect, test } from "bun:test";
import { givenTo, settled } from "./_agy-pipe-records.ts";
import { AgyWorld } from "./_agy-pipe-world.ts";
import type { AgyProgram } from "./agy-pipe.types.ts";

/** A real child with an open pipe which deliberately never sends the ready record. */
function silentOwner(): AgyProgram {
  const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  const stop = (): void => child.kill();
  return {
    id: String(child.pid),
    say: (text: string): boolean => {
      child.stdin.write(text);
      return true;
    },
    close: stop,
    interrupt: stop,
    kill: stop,
    exited: child.exited.then((): void => undefined),
    isOver: (): boolean => child.exitCode !== null || child.signalCode !== null,
  };
}

test("interrupting a shared reconnect before init releases the next message to one surviving owner", async () => {
  const agy = new AgyWorld();
  await agy.pipe.open(undefined);
  const { runner } = agy.pipe;
  const { start } = runner.deps;
  const held = silentOwner();
  const launched = Promise.withResolvers<void>();
  runner.deps.start = (): AgyProgram => {
    launched.resolve();
    return held;
  };
  try {
    const opening = runner.reopen(() => 1);
    const again = runner.reopen(() => 1);
    const stopped = Promise.allSettled([opening, again]);
    const first = agy.pipe.send({ text: "before the switch" });
    await launched.promise;
    runner.deps.start = start;
    const stopping = agy.pipe.endProcess();
    const next = agy.pipe.send({ text: "after the switch" });
    await stopping;
    expect((await stopped).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    await settled();
    expect(await first).toMatchObject({ kind: "stopped", isUngiven: true });
    expect(held.isOver()).toBe(true);
    expect(givenTo(agy)).toEqual(["after the switch"]);
    await agy.pipe.stop();
    expect(await next).toEqual({ kind: "stopped" });
  } finally {
    if (!held.isOver()) {
      held.close();
    }
  }
});
