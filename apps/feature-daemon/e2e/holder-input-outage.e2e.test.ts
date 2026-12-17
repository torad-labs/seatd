import { expect, test } from "@seatd/host/_seated-tests";
import type { StatusPressure } from "@seatd/protocol/verb-results-status";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig, terminalOf } from "./_memory-holder-rig.ts";

/*
 * Input to a seat while the terminal holder is away, through the real socket and the real daemon: the write that
 * the terminal cannot take is refused, never acknowledged, and is never typed later. Input before the outage and
 * after the reconnect reaches the terminal exactly once. Status names the outage while it lasts and keeps the refusal
 * counted after it.
 */

const seat = "input-outage";
const decoder = new TextDecoder();
const RECONNECT_MS = 1000;

test("a write during a known holder outage is refused, never typed and counted, and writes around it arrive once", async () => {
  const cleanups = createCleanups();
  try {
    const rig = memoryHolderRig(cleanups);
    const holder = memoryHolder();
    const daemon = await rig.bootOver(await rig.freshHome(), holder);
    const { pid } = unwrap(await daemon.host.spawn({ seat, provider: "/bin/sh" }));
    const terminal = terminalOf(holder, pid);
    const typed = (): string[] => terminal.written.map((bytes) => decoder.decode(bytes));

    const pressure = async (): Promise<StatusPressure | undefined> =>
      unwrap(await daemon.host.status(seat)).pressure;

    unwrap(await daemon.host.write({ seat, bytes: "before" }));
    expect(await pressure()).toBeUndefined();
    holder.isReachable = false;
    holder.dropConnection();
    await Bun.sleep(0);
    const during = await daemon.host.write({ seat, bytes: "during" });
    expect(await pressure()).toEqual({
      inputBlocked: "holderUnreachable",
      inputRefused: [{ reason: "holderUnreachable", count: 1 }],
    });
    holder.isReachable = true;
    daemon.root.clock.advance(RECONNECT_MS);
    await Bun.sleep(0);
    unwrap(await daemon.host.write({ seat, bytes: "after" }));
    expect(await pressure()).toEqual({ inputRefused: [{ reason: "holderUnreachable", count: 1 }] });

    expect(during.ok).toBe(false);
    expect(JSON.stringify(during)).toContain("BACKEND_DENIED");
    expect(JSON.stringify(during)).toContain("was not sent: the terminal holder is unreachable");
    expect(typed()).toEqual(["before", "after"]);
  } finally {
    await cleanups.runAll();
  }
});
