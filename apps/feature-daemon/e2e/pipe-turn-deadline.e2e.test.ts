import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitDelivery, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { absolute, memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { desktopSession } from "./_pipe-desktop.ts";
import { turnTo } from "./_pipe-turn.ts";

// Pause a real launcher across both the ask hold and the old input deadline. The request
// must remain observable by its original ID and be taken without a second send.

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
const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

test(
  "a turn sent while the launcher is paused stays held and reaches it on resume under its original ID",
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
    const sent = unwrap(
      await daemon.host.sendMessage({ seat: SEAT, text: "held turn", delivery: "terminal", verbatim: true }),
    );
    const longGapMs = 120_000;
    daemon.root.clock.advance(longGapMs);
    const held = unwrap(await daemon.host.deliveryStatus(sent.messageId));
    expect(held).toMatchObject({
      messageId: sent.messageId,
      text: "held turn",
      state: "queued",
      attempts: 0,
    });
    expect(held.waitsFor).toBe("launcher-not-asking");
    process.kill(desk.process.pid, "SIGCONT");
    const delivered = await awaitDelivery(daemon, sent.messageId, { states: ["actuated", "confirmed"] });
    expect(delivered.text).toBe("held turn");
  },
  LONG_TEST_TIMEOUT_MS,
);
