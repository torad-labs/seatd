import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  lose,
  lostWithCommand,
  reopened,
  saidOf,
  shownTimes,
} from "./_acp-carried-rows-scene.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What a Stop of a carried row says and writes down, through the real session, witnesses, hook, shims and shells
 * (`_acp-carried-rows-scene.ts`): a stop begun before of which nothing says whether its signal was sent is not sent
 * again and not claimed, in the answer or in the row's later end; and the log names the connection the row's command
 * was started on, not the one that happens to be open.
 */

afterAll(endOwned);

const NOT_REPORTED = "No longer running; its outcome was not reported.";
const ONCE_MORE = 2;
/** Long enough for a signal that was sent to have ended a command that does not ignore it. */
const SETTLE_MS = 300;

test(
  "a Stop of a carried command whose earlier stop may or may not have been sent says so and sends nothing, and the command's later exit is told as unreported, never as stopped",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // A stop of the launch was begun before, and whoever began it ended before saying the signal was sent.
        const mark = await intentLeftIn(old.dir);

        const reply = await scene.stop(row, "stop-uncertain");
        expect(reply).toMatchObject({ response: { subtype: "error" } });
        // Neither "was sent SIGTERM" nor "no longer running": what was done is not known, and it says that.
        expect(JSON.stringify(reply)).toContain("it is not known whether SIGTERM was sent");
        expect(endsOf(scene, row)).toEqual([]);
        await Bun.sleep(SETTLE_MS);
        // The command dies of SIGTERM when it is sent one: it runs, so none was sent.
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(await Bun.file(mark).text()).toBe("intent\n");

        // It ends by itself, as far as anyone knows: here by the test's hand.
        shell.kill("SIGKILL");
        await shell.exited;
        await reopened(scene);
        await waitUntil(() => saidOf(scene, row).includes(NOT_REPORTED), "what the row says of its command");
        expect(endsOf(scene, row)).toEqual([]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "the log of a Stop of a carried row names the connection the row's command was started on, not the one open now",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        const next = await reopened(scene);
        await waitUntil(() => shownTimes(scene, row) === ONCE_MORE, "the row shown again");
        expect(next.generation).not.toBe(old.generation);

        expect(await scene.stop(row, "stop-carried")).toMatchObject({ response: { subtype: "success" } });
        await shell.exited;
        const answered = scene.logs.filter(
          (line) => line.includes("stop_task answered") && line.includes("request=stop-carried"),
        );
        expect(answered).toHaveLength(1);
        expect(answered[0]).toContain(`generation=${old.generation} `);
        expect(answered[0]).toContain("owner=command outcome=stopped reply=ok");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
