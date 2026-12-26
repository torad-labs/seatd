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
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * What Desktop is told of a row whose record could not be read when its connection was lost. The row was shown, so
 * it is carried by what the session showed, with every name it had, before anything is read of its folder: it stays
 * listed, is said to be of a state not known, and still sets aside what `agy` writes of its name. Nothing is stopped
 * through it by this translator, also once the record reads again: what was not known then is not proven by a later
 * read. A translator that takes the folder over and reads it whole may stop it. Through the real session, witnesses,
 * folders, leases, hook, shims and real shells.
 */

afterAll(endOwned);

/** Readable beyond its owner: such a record is another's as far as anything shows, and is not read. */
const OPEN_TO_OTHERS = "644";
const OWNER_ONLY = "600";
/** Long enough for a signal that was sent to have ended the shell, and for what a step would draw to be drawn. */
const SETTLE_MS = 300;
const UNVERIFIED =
  "stop_task: seatd-pipe could not verify which processes are this command's, so nothing was stopped; press Stop again to choose what happens to it";
const UNKNOWN = "State unknown: it could not be verified whether this command still runs.";

test(
  "a row whose record could not be read when its connection was lost stays listed and unknown: its Stop is refused, also once the record reads again, until a translator that takes the folder over stops it",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        const record = `${old.dir}/rows/${row}.json`;
        await Bun.$`chmod ${OPEN_TO_OTHERS} ${record}`.quiet();
        await lose(scene, old);

        const refused = await scene.stop(row, "stop-unread");
        expect(recordField(refused, "response")).toMatchObject({ subtype: "error", error: UNVERIFIED });
        expect(listedNow(scene)).toContain(row);
        const asked = await scene.control(
          "background-1",
          wireObject([
            ["subtype", "background_tasks"],
            ["tool_use_id", TASK],
          ]),
        );
        expect(recordField(recordField(asked, "response"), "response")).toEqual({ backgrounded: true });

        await Bun.$`chmod ${OWNER_ONLY} ${record}`.quiet();
        const again = await scene.stop(row, "stop-read");
        expect(recordField(again, "response")).toMatchObject({ subtype: "error", error: UNVERIFIED });
        expect(listedNow(scene)).toContain(row);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(endsOf(scene, row)).toEqual([]);

        // The next `agy` is shown the row as one whose state is not known.
        await reopened(scene);
        await waitUntil(() => saidOf(scene, row).length > 0, "what the row says of its command");
        expect(saidOf(scene, row)).toEqual([UNKNOWN]);
        expect(listedNow(scene)).toContain(row);

        // Another translator resumes the session, takes the folder over and reads it whole: the row is its to stop.
        const resumed = await scene.resumed();
        expect(recordField(await resumed.stop(row, "resumed"), "response")).toMatchObject({
          subtype: "success",
        });
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "the old command's banner, read after a row whose record could not be read was lost and its task name taken by the replacement's command, is neither's: both run on, both stay listed, and nothing is told ended",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await Bun.$`chmod ${OPEN_TO_OTHERS} ${old.dir}/rows/${row}.json`.quiet();
        await lose(scene, old);
        const next = await reopened(scene);
        const later = await leftRunning(scene, { witness: next, started, rows: 2 });

        scene.transcriptSays({
          kind: "wakeup_message",
          sender: TASK,
          taskId: TASK,
          status: "failed",
          summary: "exit 1",
        });
        await Bun.sleep(SETTLE_MS);

        expect(endsOf(scene, later.row)).toEqual([]);
        expect(endsOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).toContain(later.row);
        expect(listedNow(scene)).toContain(row);
        expect([shell, later.shell].map((child) => isProcessRunning(child.pid))).toEqual([true, true]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
