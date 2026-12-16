import { expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig, terminalOf } from "./_memory-holder-rig.ts";

/*
 * Input to a seat while the terminal holder is away, through the real socket and the real daemon: the write that
 * the terminal cannot take is refused, never acknowledged, and is never typed later. Input before the outage and
 * after the reconnect reaches the terminal exactly once.
 */

const seat = "input-outage";
const decoder = new TextDecoder();
const RECONNECT_MS = 1000;

test("a write during a known holder outage is refused and never typed, and writes around it arrive once", async () => {
  const cleanups = createCleanups();
  try {
    const rig = memoryHolderRig(cleanups);
    const holder = memoryHolder();
    const daemon = await rig.bootOver(await rig.freshHome(), holder);
    const { pid } = unwrap(await daemon.host.spawn({ seat, provider: "/bin/sh" }));
    const terminal = terminalOf(holder, pid);
    const typed = (): string[] => terminal.written.map((bytes) => decoder.decode(bytes));

    unwrap(await daemon.host.write({ seat, bytes: "before" }));
    holder.isReachable = false;
    holder.dropConnection();
    await Bun.sleep(0);
    const during = await daemon.host.write({ seat, bytes: "during" });
    holder.isReachable = true;
    daemon.root.clock.advance(RECONNECT_MS);
    await Bun.sleep(0);
    unwrap(await daemon.host.write({ seat, bytes: "after" }));

    expect(during.ok).toBe(false);
    expect(JSON.stringify(during)).toContain("BACKEND_DENIED");
    expect(JSON.stringify(during)).toContain("was not sent: the terminal holder is unreachable");
    expect(typed()).toEqual(["before", "after"]);
  } finally {
    await cleanups.runAll();
  }
});
