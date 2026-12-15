import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive, awaitSeatGone, awaitValue } from "./_awaits.ts";
import { bootWithWorkDir, isSeatAlive } from "./_cli.ts";
import { createFleetWorld, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { drive, scriptOf, unwrap } from "./_harness.ts";
import { declareAndStart, resultOf, SEAT, seatClientOf } from "./_seat-done.ts";

/**
 * The stop an accepted Done schedules, when its caller keeps the connection open, and the name its run is read by
 * once the seat was renamed while it ran.
 */

const world = createFleetWorld();
afterEach(world.runAll);

const QUIET = scriptOf(["ok\r\n"]);
/** Past the Done's 2 s grace before it stops a run whose caller has not hung up. */
const PAST_STOP_GRACE_MS = 2500;
const RENAMED = "builder-renamed";

test(
  "with the caller's connection kept open, stops the run once the grace ends",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET });
    const token = await declareAndStart(daemon, { seat: SEAT, workDir });
    const asSeat = await seatClientOf(world, { daemon, token });
    unwrap(await asSeat.done({ result: "finished" }));
    expect(await isSeatAlive(daemon, SEAT)).toBe(true);

    daemon.root.clock.advance(PAST_STOP_GRACE_MS);
    await awaitSeatGone(daemon, SEAT, { what: "the run stopped at the grace's end" });
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "done", result: "finished" });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "an owner's restart inside the grace keeps the new run: the stop at the grace's end is the old run's only",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET });
    const token = await declareAndStart(daemon, { seat: SEAT, workDir });
    const asSeat = await seatClientOf(world, { daemon, token });
    const receipt = unwrap(await asSeat.done({ result: "finished" }));
    unwrap(await drive(daemon.root, daemon.host.restart(SEAT)));
    await awaitAlive(daemon, SEAT, { isAlive: true });
    const next = await resultOf(daemon, { seat: SEAT });
    expect(next).toMatchObject({ state: "running" });
    expect(next.episode).not.toBe(receipt.episode);

    daemon.root.clock.advance(PAST_STOP_GRACE_MS);
    await Bun.sleep(1);
    expect(await isSeatAlive(daemon, SEAT)).toBe(true);
    expect(await resultOf(daemon, { seat: SEAT })).toMatchObject({ state: "running", episode: next.episode });
    expect(await resultOf(daemon, { seat: SEAT, episode: receipt.episode })).toMatchObject({ state: "done" });
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "of a seat renamed while it ran, is read by its new name, during the run and once it has ended",
  async () => {
    const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: QUIET, storage: "sqlite-file" });
    const token = await declareAndStart(daemon, { seat: SEAT, workDir });
    unwrap(await daemon.host.seatRename(SEAT, RENAMED));
    expect(await resultOf(daemon, { seat: RENAMED })).toMatchObject({ state: "running", seat: RENAMED });

    const asSeat = await seatClientOf(world, { daemon, token });
    const receipt = unwrap(await asSeat.done({ result: "finished under a new name" }));
    expect(receipt.seat).toBe(RENAMED);
    asSeat.close();
    await awaitSeatGone(daemon, RENAMED, { what: "the renamed seat ended by its own Done" });

    // The pair the receipt gave reads the run, by the name the episode store keeps it under once it ended.
    const read = await awaitValue(
      daemon,
      async () => {
        const answer = await resultOf(daemon, { seat: receipt.seat, episode: receipt.episode });
        if (answer.state === "done") {
          return answer;
        }
      },
      { what: "the ended run read by its new name" },
    );
    expect(read).toMatchObject({
      seat: RENAMED,
      episode: receipt.episode,
      result: "finished under a new name",
    });
    expect(await resultOf(daemon, { seat: RENAMED })).toMatchObject({ state: "done", seat: RENAMED });
    const byOldName = await resultOf(daemon, { seat: SEAT, episode: receipt.episode });
    expect(byOldName).toMatchObject({ state: "unknown" });
    expect("reason" in byOldName && byOldName.reason).toContain(`recorded under seat ${RENAMED}`);
  },
  SLOW_TEST_TIMEOUT_MS,
);
