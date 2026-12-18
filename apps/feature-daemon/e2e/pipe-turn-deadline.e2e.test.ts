import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { absolute, memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { desktopSession } from "./_pipe-desktop.ts";
import { TURN_DEADLINE_MS, turnTo } from "./_pipe-turn.ts";

/*
 * The restart tests' turn helper (_pipe-turn.ts) against a launcher that stops asking: a real `seatd-pipe` takes one
 * turn, is then held still, and the daemon's clock runs past its hold and its window for the next ask. The helper
 * sends the turn again and again, every refusal being a launcher not asking, and must end with that refusal named
 * within its own deadline, long before the test's limit would end it without a word.
 */

const SEAT = "desk";
const SESSION = "5e55a0f0-0000-4000-8000-000000000001";
/** The daemon's hold of a launcher's ask, and its window after that, on its clock (seat-pipe-input.service.ts). */
const HOLD_MS = 4000;
const GONE_AFTER_MS = 6000;
/**
 * How long, in real time, the daemon gets to read what the launcher had already sent when it was held still. A late
 * acknowledgement of the first turn may still be in the socket; read after the clock jumps, it would be handed the next
 * turn. Read first, it is an ask like any other and ends with the hold. Nothing the daemon shows says the socket is empty.
 */
const IN_TRANSIT_MS = 100;
/** What the deadline's end may take past the deadline itself: the last send and its wait. */
const END_SLACK_MS = 10_000;

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

test(
  "a turn to a seat whose launcher stopped asking throws with the daemon's refusal within the helper's deadline",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const workDir = `${home.dir}/work`;
    const transcriptHome = `${home.dir}/harness-home`;
    await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
    const daemon = await rig.bootOver(home, holder, { transcriptHomeDir: absolute(transcriptHome) });
    const desk = await desktopSession({ daemon: { home }, workDir, transcriptHome }, SESSION);
    cleanups.add(() => {
      if (desk.process.exitCode === null && desk.process.signalCode === null) {
        // A launcher held still is let go first, so the kill reaches it.
        process.kill(desk.process.pid, "SIGCONT");
        desk.process.kill();
      }
    });
    await awaitValue(
      daemon,
      async () => {
        const row = unwrap(await daemon.host.list()).seats.find((listed) => listed.seat === SEAT);
        if (row?.isPipe === true && row.pid !== undefined && row.pid > 0) {
          return row;
        }
      },
      { what: "the pipe seat running" },
    );
    expect(["actuated", "confirmed"]).toContain(await turnTo(daemon, { seat: SEAT, words: "taken" }));

    process.kill(desk.process.pid, "SIGSTOP");
    await Bun.sleep(IN_TRANSIT_MS);
    daemon.root.clock.advance(HOLD_MS + 1);
    daemon.root.clock.advance(GONE_AFTER_MS + 1);
    const startedAt = performance.now();
    // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
    const failure = await turnTo(daemon, { seat: SEAT, words: "never taken" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      message: expect.stringContaining(
        "the last refusal was: pipe seat: the seat's launcher has not asked for input in 6000 ms",
      ),
    });
    expect(performance.now() - startedAt).toBeLessThan(TURN_DEADLINE_MS + END_SLACK_MS);
  },
  LONG_TEST_TIMEOUT_MS,
);
