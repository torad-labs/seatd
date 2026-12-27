import { createSeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { awaitLine, newDrainMachine, RESUMED, specsOf, waitQuietly } from "./_drain-machine.ts";
import { SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { unwrap } from "./_harness.ts";

/**
 * A run that recorded its Done and was still inside its stop's grace when a graceful drain ended it is not brought
 * back by the next daemon: it ended its work, and a restart from its declaration would never say Done again.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const FINISHED = "shell-a";
const WORKING = "shell-b";

test(
  "a seat whose Done was recorded before a graceful drain stays stopped, beside one that restarts",
  async () => {
    const machine = await newDrainMachine(cleanups);
    const before = await machine.boot({ resumeAfterDrain: "off" });
    const { workDir } = machine;
    unwrap(await before.host.declare({ seat: FINISHED, provider: "/bin/bash", workDir }));
    unwrap(await before.host.declare({ seat: WORKING, provider: "/bin/bash", workDir }));
    const { token } = unwrap(await before.host.start({ seat: FINISHED }));
    unwrap(await before.host.start({ seat: WORKING }));
    const asSeat = unwrap(await createSeatdClient({ socketPath: before.root.config.socketPath, token }));
    cleanups.add(() => {
      asSeat.close();
    });
    // The connection stays open and the clock does not move: the drain catches the run inside its stop's grace.
    const receipt = unwrap(await asSeat.done({ result: "finished before the drain" }));
    expect(await before.stop()).toBe(0);

    const after = await machine.boot({ resumeAfterDrain: "off" });
    const line = await awaitLine(after, { logger: machine.logger, message: RESUMED });
    await waitQuietly(after);

    expect(line.fields).toEqual({ resumed: [WORKING], skipped: [], failed: [] });
    expect(unwrap(await after.host.alive(FINISHED)).isAlive).toBe(false);
    expect(specsOf(machine.recording, FINISHED)).toBe(1);
    expect(specsOf(machine.recording, WORKING)).toBe(2);
    expect(unwrap(await after.host.result({ seat: FINISHED }))).toMatchObject({
      state: "done",
      episode: receipt.episode,
      result: "finished before the drain",
    });
  },
  SLOW_TEST_TIMEOUT_MS,
);
