import { expect, test } from "bun:test";
import { readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import {
  conversationOf,
  exitWithin,
  forgetScene,
  inFolder,
  linesOf,
  lockOf,
  startCheck,
  until,
} from "./_check-run-scene.ts";
import { readRecords } from "./check-host.adapter.ts";

/*
 * How a check run that is not kept ends when something cuts it short, started from source against the scripted agy
 * (`_check-run-scene.ts`). This protects that a stop signal while the scenarios run ends the run through its own
 * path: the run asks the agent's delete once, writes its record, gives its lock back, so the next run starts as if
 * none had run, and exits 130; and that a run whose end fails part way still writes its record, saying why its
 * conversation was not deleted.
 */

const TEST_MS = 90_000;
const INTERRUPTED_EXIT = 130;
const WAIT_MS = 60_000;
const QUICK = { deleteMs: 100, isHanging: false };

test(
  "a stop signal while the scenarios run writes the record, gives the lock back and exits 130",
  () =>
    inFolder("seatd-check-stopped-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: QUICK, forgetMs: undefined, bun: process.execPath });
      const check = startCheck(folder, scene);
      const own = `${scene.store}/conversations/${scene.id}.db`;
      const isOpened = await until(() => readTextSync(own) !== undefined, Date.now() + WAIT_MS);
      check.kill("SIGINT");

      expect({ isOpened, code: await exitWithin(check, WAIT_MS) }).toEqual({
        isOpened: true,
        code: INTERRUPTED_EXIT,
      });
      expect(lockOf(scene)).toBeUndefined();
      expect(readRecords(scene.root, "antigravity").at(-1)?.reason).toBe("a stop signal ended the run");
      expect(linesOf(scene.asked)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(conversationOf(scene)).toEqual({ id: scene.id, isRemoved: true, reason: undefined });
    }),
  TEST_MS,
);

test(
  "a run whose end fails part way still writes its record, its conversation not removed and why",
  () =>
    inFolder("seatd-check-end-fails-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: QUICK, forgetMs: undefined, bun: process.execPath });
      try {
        const check = startCheck(folder, scene);
        const own = `${scene.store}/conversations/${scene.id}.db`;
        const isOpened = await until(() => readTextSync(own) !== undefined, Date.now() + WAIT_MS);
        // The run's folder is in this one: once it cannot be changed, removing the run's folder fails.
        await Bun.$`chmod 500 ${folder}`;

        expect({ isOpened, hasEnded: (await exitWithin(check, WAIT_MS)) !== undefined }).toEqual({
          isOpened: true,
          hasEnded: true,
        });
        expect(linesOf(scene.asked)).toEqual([]);
        expect(conversationOf(scene)).toMatchObject({ id: scene.id, isRemoved: false });
        expect(conversationOf(scene)?.reason).toStartWith("the run's end failed");
        expect(lockOf(scene)).toBeUndefined();
      } finally {
        await Bun.$`chmod 700 ${folder}`;
      }
    }),
  TEST_MS,
);
