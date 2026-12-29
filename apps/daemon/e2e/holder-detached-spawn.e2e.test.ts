import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { readSeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig, SEAT, seatInfo, stopGracefully } from "./_memory-holder-rig.ts";

/*
 * A caller that asks for a detached terminal gets one that outlives its own connection. The seatd command is such a
 * caller: it connects, spawns and exits, so without this every terminal it started was stamped lost the moment it
 * closed, and the next daemon released the seat instead of taking it over.
 */

/** Long enough for the daemon to have handled the closed connection before it is stopped. */
const CLOSE_SETTLE_MS = 300;
// Booting more than one daemon over one holder took over Bun's default 5 s at a load near 170.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

/** Runs one call on a connection of its own, closes it, and gives the daemon time to see it close. */
async function onClosingConnection(
  daemon: BootedDaemon,
  verb: "spawn" | "respawn",
  args: Record<string, string | boolean | readonly string[]>,
): Promise<number> {
  const caller = await daemon.connect(daemon.hostToken);
  const spawned = unwrap(await caller.call(verb, { args: { seat: SEAT, ...args }, read: readSpawnResult }));
  caller.close();
  await Bun.sleep(CLOSE_SETTLE_MS);
  return spawned.pid;
}

async function restarted(
  first: BootedDaemon,
  holder: ReturnType<typeof memoryHolder>,
): Promise<BootedDaemon> {
  await stopGracefully(first);
  return bootOver(first.home, holder);
}

describe("a detached spawn outlives the connection that asked for it", () => {
  test("only boolean detached launches outlive their callers; the holder restores both spawn and respawn", async () => {
    const holder = memoryHolder();
    const first = await bootOver(await freshHome(), holder);
    const refused = await first.host.call("spawn", {
      args: { seat: SEAT, provider: "claude", detached: "yes" },
      read: readSpawnResult,
    });
    expect(refused.ok).toBe(false);
    expect(
      await first.host.call("seatInfo", { args: { seat: SEAT }, read: readSeatInfoResult }),
    ).toMatchObject({
      ok: false,
    });

    const pid = await onClosingConnection(first, "spawn", { provider: "claude", detached: true });
    const second = await restarted(first, holder);
    expect(await seatInfo(second)).toMatchObject({ state: "live", pid });

    const replacement = await onClosingConnection(second, "respawn", { detached: true });
    expect(replacement).not.toBe(pid);
    const third = await restarted(second, holder);
    expect(await seatInfo(third)).toMatchObject({ state: "live", pid: replacement });
  });
});
