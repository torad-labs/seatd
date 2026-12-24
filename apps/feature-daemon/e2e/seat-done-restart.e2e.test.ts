import { createSeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitSeatGone, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig, SEAT, terminalOf } from "./_memory-holder-rig.ts";

/*
 * A Done the daemon recorded but did not finish: the daemon ends after the record and before the run's stop, and
 * the daemon that takes the seat over from the terminal holder stops it, since the seat said Done and will not say
 * it again.
 */

// Two daemons over one holder, as the holder's own restart tests boot them.
const TEST_TIMEOUT_MS = 30_000;
const RESULT = "the report is written; nothing is left to do";

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

test("after a crash between Done and stop, takeover stops only the completed run", async () => {
  const home = await freshHome();
  const holder = memoryHolder();
  const first = await bootOver(home, holder);
  const spawned = unwrap(await first.host.spawn({ seat: SEAT, provider: "claude" }));
  const terminal = terminalOf(holder, spawned.pid);
  const other = "working";
  const working = unwrap(await first.host.spawn({ seat: other, provider: "claude" }));
  const survivor = terminalOf(holder, working.pid);
  const asSeat = unwrap(
    await createSeatdClient({ socketPath: first.root.config.socketPath, token: spawned.token }),
  );
  cleanups.add(() => {
    asSeat.close();
  });
  const receipt = unwrap(await asSeat.done({ result: RESULT }));
  expect(spawned.episode).toBeDefined();
  expect(receipt.episode).toBe(spawned.episode ?? "");

  // The daemon fails before the grace or a hang-up issues the stop: the record is on disk and the run is still held.
  first.root.signals.fail(new Error("the daemon ended between the record and the stop"));
  expect(await drive(first.root, first.exited)).toBe(1);
  expect(await first.stop()).toBe(1);
  expect(terminal.isOpen).toBe(true);
  expect(terminal.signals).toEqual([]);

  const second = await bootOver(home, holder);
  await awaitValue(second, () => terminal.signals.at(0), { what: "the taken-over run's stop" });
  terminal.end({ code: undefined, signal: "SIGTERM" });
  await awaitSeatGone(second, SEAT, { what: `${SEAT} stopped after its recorded Done` });
  expect(unwrap(await second.host.result({ seat: SEAT, episode: spawned.episode }))).toMatchObject({
    state: "done",
    result: RESULT,
  });

  expect(unwrap(await second.host.result({ seat: other }))).toMatchObject({
    state: "running",
    episode: working.episode,
  });
  expect(unwrap(await second.host.alive(other)).isAlive).toBe(true);
  expect(survivor.signals).toEqual([]);
});
