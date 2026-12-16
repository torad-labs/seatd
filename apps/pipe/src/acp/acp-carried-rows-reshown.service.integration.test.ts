import { afterAll, expect, test } from "bun:test";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import {
  CARRIED_TEST_MS,
  endsOf,
  leftRunning,
  listedNow,
  lose,
  lostWithCommand,
  recordedRows,
  reopened,
  saidOf,
  shownTimes,
} from "./_acp-carried-rows-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";

/*
 * A carried row is shown again on each connection that opens, as what is found of its command then. Finding that
 * out waits on the system, and a row can end while it waits: by its own watch, which saw its command gone, or by a
 * Stop. A row that has ended is not shown again by an answer that was read before it ended. And a row's watch ends
 * the row only on a folder that is still the one its translator wrote: a command seen gone proves nothing of whose the
 * records are. Through the real session, witnesses, hook, shims and shells (`_acp-carried-rows-scene.ts`); the one
 * thing a test holds is how long an answer takes to come (`_acp-reconnect-holds.ts`).
 */

afterAll(endOwned);

const NOT_REPORTED = "No longer running; its outcome was not reported.";
const UNKNOWN = "State unknown: it could not be verified whether this command still runs.";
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

/** The owner record `text` of another session: the one thing in it that is not what its translator wrote. */
function ofAnotherSession(text: string): string {
  const owner = ownerOf(text);
  if (owner === undefined) {
    throw new Error("the folder's owner record did not read as one");
  }
  return ownerTextOf({ ...owner, session: { ...owner.session, id: "session-elsewhere" } });
}

/** An owner record that is not the one its translator wrote: how the written text is damaged, and what to call it. */
interface Damage {
  readonly label: string;
  damage(text: string): string;
}

const DAMAGES: readonly Damage[] = [
  { label: "reads as no owner record", damage: (): string => "{}\n" },
  { label: "names another session, and all else as it was written", damage: ofAnotherSession },
];

test.each(DAMAGES)(
  "a row whose command ends after its folder's owner record $label is not retired by the watch it has: its record stays, it stays listed, and it says its state is unknown",
  async ({ damage }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const first = await lostWithCommand(scene, started);
        await lose(scene, first.old);
        await reopened(scene);
        // Shown again as running, on the folder as its translator wrote it: its command is watched from here.
        await waitUntil(
          () => shownTimes(scene, first.row) === ONCE_MORE,
          "the first command's row shown again",
        );
        const owner = `${first.old.dir}/owner.json`;
        replacePrivateFileSync(owner, damage(await Bun.file(owner).text()));
        // Nothing reads the folder again before the command ends, by the test's hand: its watch sees it gone.
        first.shell.kill("SIGKILL");
        await first.shell.exited;
        await waitUntil(() => saidOf(scene, first.row).includes(UNKNOWN), "the first row said to be unknown");

        expect(await recordedRows(first.old)).toContain(first.row);
        expect(listedNow(scene)).toContain(first.row);
        expect(saidOf(scene, first.row)).not.toContain(NOT_REPORTED);
        expect(endsOf(scene, first.row)).toEqual([]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
