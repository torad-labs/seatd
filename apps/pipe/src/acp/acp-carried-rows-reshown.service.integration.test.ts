import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  leftRunning,
  listedNow,
  lose,
  lostWithCommand,
  reopened,
  saidOf,
  shownTimes,
} from "./_acp-carried-rows-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * A carried row is shown again on each connection that opens, as what is found of its command then. Finding that
 * out waits on the system, and a row can end while it waits: by its own watch, which saw its command gone, or by a
 * Stop. A row that has ended is not shown again by an answer that was read before it ended. Through the real session,
 * witnesses, hook, shims and shells (`_acp-carried-rows-scene.ts`); the one thing a test holds is how long an answer
 * takes to come (`_acp-reconnect-holds.ts`).
 */

afterAll(endOwned);

const NOT_REPORTED = "No longer running; its outcome was not reported.";
const SECOND_AGENT = 1;
const ONCE_MORE = 2;

test(
  "a row whose command ends while another row's command is still being read is not shown again when that read comes in",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        // One command is left running on the first connection, and another on the second.
        const first = await lostWithCommand(scene, started);
        await lose(scene, first.old);
        const second = await reopened(scene);
        await waitUntil(
          () => shownTimes(scene, first.row) === ONCE_MORE,
          "the first command's row shown again",
        );
        const later = await leftRunning(scene, { witness: second, started, rows: 2 });
        await lose(scene, second, SECOND_AGENT);

        // A third connection opens. Both commands are found running, and the second's answer is slow to come.
        const hold = scene.holdStateOf(later.row);
        scene.say("third");
        await hold.found;
        // Meanwhile the first command ends, by the test's hand, and the watch it has had since retires its row.
        first.shell.kill("SIGKILL");
        await first.shell.exited;
        await waitUntil(() => saidOf(scene, first.row).includes(NOT_REPORTED), "the first row's retirement");
        expect(listedNow(scene)).not.toContain(first.row);
        const shown = shownTimes(scene, first.row);

        hold.release();
        await waitUntil(
          () => shownTimes(scene, later.row) === ONCE_MORE,
          "the second command's row shown again",
        );
        // What was read of the first command before it ended brings its row back nowhere.
        expect(shownTimes(scene, first.row)).toBe(shown);
        expect(listedNow(scene)).not.toContain(first.row);
        expect(listedNow(scene)).toContain(later.row);
        expect(saidOf(scene, first.row)).toEqual([NOT_REPORTED]);
        expect(endsOf(scene, first.row)).toEqual([]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
