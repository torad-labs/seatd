import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  lose,
  lostWithCommand,
  reopened,
  rowsShownFor,
  saidOf,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * How the row of a command that outlived its `agy` ends, and what its Stop answers while no `agy` is open, through
 * the real session, witness, hook, shims and shells (`_acp-carried-rows-scene.ts`). An exit nobody reported is said
 * once and told no terminal status; a Stop is made on the row whether or not a connection is open; and a record that
 * could not be read is never taken for a row that is not there.
 */

afterAll(endOwned);

const OPEN_TO_OTHERS = "644";
const OWNER_ONLY = "600";

const NOT_REPORTED = "No longer running; its outcome was not reported.";

test(
  "after agy is lost, a command that ended with nobody to report it says so once and is listed no longer: it is told no terminal status",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // The test's own end of it, while no `agy` is open to say how it ended.
        shell.kill("SIGKILL");
        await shell.exited;
        await reopened(scene);
        await waitUntil(() => saidOf(scene, row).length > 0, "what the row says of its command");
        expect(saidOf(scene, row)).toEqual([NOT_REPORTED]);
        await waitUntil(() => !listedNow(scene).includes(row), "the row leave the list");
        // Nobody stopped it and nobody saw how it ended: it is not called stopped, completed or failed.
        expect(endsOf(scene, row)).toEqual([]);
        expect(await scene.stop(row, "stop-ended")).toMatchObject({ response: { subtype: "error" } });
        expect(saidOf(scene, row)).toEqual([NOT_REPORTED]);
        expect(endsOf(scene, row)).toEqual([]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "between connections, with no agy open, Stop of a command that outlived its agy stops that command and ends its row",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        expect(isProcessRunning(shell.pid)).toBe(true);

        expect(await scene.stop(row)).toMatchObject({ response: { subtype: "success" } });
        expect(isProcessRunning(shell.pid)).toBe(false);
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
        expect(endsOf(scene, row).map((line) => [line.status, line.summary])).toEqual([
          ["stopped", "Stopped"],
        ]);
        expect(listedNow(scene)).not.toContain(row);
        // The next `agy` is shown nothing of a row that is over.
        await reopened(scene);
        expect(rowsShownFor(scene, TASK)).toEqual([row]);
        expect(endsOf(scene, row)).toHaveLength(1);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a row whose record cannot be read just now is not called gone: its Stop says to try again, and is made once it reads",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        const record = `${old.dir}/rows/${row}.json`;
        // Readable beyond its owner, the record is another's as far as anything shows, and is not read.
        await Bun.$`chmod ${OPEN_TO_OTHERS} ${record}`.quiet();
        expect(await scene.stop(row, "stop-unread")).toMatchObject({
          response: {
            subtype: "error",
            error: `stop_task: task ${row} could not be looked up just now, so nothing was stopped; try again`,
          },
        });
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(endsOf(scene, row)).toEqual([]);

        await Bun.$`chmod ${OWNER_ONLY} ${record}`.quiet();
        expect(await scene.stop(row, "stop-read")).toMatchObject({ response: { subtype: "success" } });
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
