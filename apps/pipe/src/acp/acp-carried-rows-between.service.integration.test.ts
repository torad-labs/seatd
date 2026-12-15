import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  lose,
  lostWithCommand,
  saidOf,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * What Desktop is told of commands that outlived their connection while no `agy` is open: after the connection was
 * lost and before another opened, which may never happen. Desktop replaces its list of running rows with each one
 * it is given, so every list written then holds every carried row not yet ended, whether or not a later connection
 * has drawn it; and a row is found by its own record, however many rows its folder records. Through the real session,
 * witnesses, folders, leases, hook, shims and a real shell.
 */

afterAll(endOwned);

/** More rows than a folder's listing was once cut off at. */
const MANY_ROWS = 300;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;

const UNCERTAIN =
  "stop_task: an earlier stop of this command was begun and it is not known whether SIGTERM was sent, " +
  "so it was not sent again; the command stays listed until it ends, and seatd-pipe does not force it";
const GONE = "No longer running; its outcome was not reported.";

/** The digits of the last part of a row's id. */
const ID_TAIL = 12;

/** A row of a command no launch was witnessed for, as the session records one, by a number of its own. */
function fillerRow(index: number): string {
  return `acp-task-00000000-0000-4000-9000-${String(index).padStart(ID_TAIL, "0")}`;
}

test(
  "a Stop refused between connections lists the still-running row again, and Desktop is told it is in the background",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // An earlier stop of its launch left its intent, and no word that the signal was sent.
        await intentLeftIn(old.dir);

        const reply = await scene.stop(row, "stop-uncertain");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "error" });
        // No `agy` is open and none was opened since: the list written with the refusal still holds the row.
        expect(listedNow(scene)).toContain(row);
        expect(endsOf(scene, row)).toEqual([]);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);

        const asked = await scene.control(
          "background-1",
          wireObject([
            ["subtype", "background_tasks"],
            ["tool_use_id", TASK],
          ]),
        );
        expect(recordField(recordField(asked, "response"), "response")).toEqual({ backgrounded: true });
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a carried row is stopped by its own record though its folder records more rows than were once listed, and the list after is every other row still carried",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        for (let index = 0; index < MANY_ROWS; index += 1) {
          old.noteRow?.({
            rowId: fillerRow(index),
            toolUseId: `item-${index}`,
            launchName: `item-${index}`,
            launch: undefined,
            taskType: "local_bash",
            isBackgrounded: true,
            description: "another command",
          });
        }
        await lose(scene, old);

        const reply = await scene.stop(row, "stop-many");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "success" });
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
        expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
        // The stopped row is listed no longer; every other carried row still is.
        const listed = listedNow(scene);
        expect(listed).not.toContain(row);
        expect(listed).toContain(fillerRow(0));
        expect(listed).toContain(fillerRow(MANY_ROWS - 1));
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a carried command that ends after a Stop that may or may not have signalled it is told once that it no longer runs and leaves the list: it is sent nothing and is never called stopped",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // An earlier stop of its launch left its intent, and no word that the signal was sent.
        await intentLeftIn(old.dir);
        const reply = await scene.stop(row, "stop-uncertain");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "error", error: UNCERTAIN });
        await Bun.sleep(SETTLE_MS);
        // While it runs it was sent nothing, is told nothing, and stays listed.
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(saidOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).toContain(row);

        // It ends by no stop of this session's.
        shell.kill("SIGKILL");
        await shell.exited;
        await waitUntil(() => saidOf(scene, row).length > 0, "the row to say it no longer runs");
        expect(saidOf(scene, row)).toEqual([GONE]);
        expect(endsOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).not.toContain(row);
        expect(scene.logs.filter((line) => line.includes("stop_task settled"))).toHaveLength(1);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
