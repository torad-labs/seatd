import { expect, test } from "bun:test";
import { folderNamesSync, readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import type { DeleteWay } from "./_check-agy-scene.ts";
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
import { FIRST_STOP } from "./check-end.adapter.ts";
import { readRecords } from "./check-host.adapter.ts";

/*
 * How a check run that is not kept ends when something cuts it short, started from source against the scripted agy
 * (`_check-run-scene.ts`). This protects that a stop signal ends the run through its own path at every moment the
 * run holds its lock, the moment it takes it included: the run writes its record, gives its lock back, so the next run
 * starts as if none had run, and exits 130, and one that came while the scenarios ran asks the agent's delete once;
 * that a second stop signal ends every process of the run, the agent, its recorder and the translator, even an agent
 * that refuses to end, removes the run's folder and exits 130 without going on with the normal end; and that a run whose end fails part way still writes its record, saying why its
 * conversation was not deleted.
 */

const TEST_MS = 90_000;
const INTERRUPTED_EXIT = 130;
const WAIT_MS = 60_000;
const QUICK = { deleteMs: 100, isHanging: false };
const RUN_FOLDER = /^seatd-check-/u;
/** The run's processes the test knows by pid: the agent, its recorder and the translator. */
const RUN_PROCESSES = 3;
/** An agent whose ACP side ignores every stop signal and the end of its input: only a kill ends it. */
const STUBBORN: DeleteWay = { ...QUICK, isStubborn: true };

/** Waits until `isDone` holds, looking every millisecond, or `deadline` passes; answers whether it held. */
async function whenSeen(isDone: () => boolean, deadline: number): Promise<boolean> {
  if (isDone()) {
    return true;
  }
  if (Date.now() > deadline) {
    return false;
  }
  await Bun.sleep(1);
  return whenSeen(isDone, deadline);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

/** The run folders under `folder`, the check's TMPDIR. */
function runFoldersIn(folder: string): readonly string[] {
  return (folderNamesSync(folder) ?? []).filter((name) => RUN_FOLDER.test(name));
}

/** The pid of the running process `pid`'s parent, or undefined when none runs. */
function parentOf(pid: number): number | undefined {
  const shown = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const parent = Number(shown.stdout.toString().trim());
  if (!(Number.isSafeInteger(parent) && parent > 1)) {
    return undefined;
  }
  return parent;
}

/** The run's agent, its recorder and the translator over that, as the agent noted itself and ps shows the rest. */
function runPidsOf(pidsFile: string): readonly number[] {
  const noted = linesOf(pidsFile).at(0);
  if (!Array.isArray(noted)) {
    return [];
  }
  const [agent, recorder] = noted.filter((pid): pid is number => typeof pid === "number");
  if (agent === undefined || recorder === undefined) {
    return [];
  }
  return [agent, recorder, parentOf(recorder) ?? 0];
}

test(
  "a stop signal the moment the run takes its lock gives the lock back, writes the record and exits 130",
  () =>
    inFolder("seatd-check-locked-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: QUICK, forgetMs: undefined, bun: process.execPath });
      const check = startCheck(folder, scene);
      const isLocked = await whenSeen(() => lockOf(scene) !== undefined, Date.now() + WAIT_MS);
      check.kill("SIGINT");

      expect({ isLocked, code: await exitWithin(check, WAIT_MS) }).toEqual({
        isLocked: true,
        code: INTERRUPTED_EXIT,
      });
      expect(lockOf(scene)).toBeUndefined();
      expect(readRecords(scene.root, "antigravity").at(-1)?.reason).toBe("a stop signal ended the run");
    }),
  TEST_MS,
);

test(
  "two stop signals end every process of the run, even an agent that refuses to end, and remove its folder",
  () =>
    inFolder("seatd-check-forced-end-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: STUBBORN, forgetMs: undefined, bun: process.execPath });
      const forced = startCheck(folder, scene);
      const own = `${scene.store}/conversations/${scene.id}.db`;
      const isOpened = await until(() => readTextSync(own) !== undefined, Date.now() + WAIT_MS);
      const pids = runPidsOf(scene.pids);
      // The second is sent only once the run said it took the first, so the two are never taken as one; it lands
      // while the normal end the first started waits on an agent that will not end.
      forced.kill("SIGTERM");
      const isAsked = await until(
        () => readTextSync(scene.stderr)?.includes(FIRST_STOP) === true,
        Date.now() + WAIT_MS,
      );
      const second = performance.now();
      forced.kill("SIGTERM");
      const code = await exitWithin(forced, WAIT_MS);
      // Measured for the report only: how soon the run exits depends on the machine, what it leaves does not.
      process.stderr.write(
        `the forced run exited ${String(Math.round(performance.now() - second))} ms after its second stop signal\n`,
      );
      // The agent refuses every stop signal, so its being gone is the forced end's kill; a killed process is gone
      // once the system has taken it back from its parent.
      const isGone = await until(() => pids.every((pid) => !isRunning(pid)), Date.now() + WAIT_MS);

      expect({ isOpened, isAsked, code, pids: pids.length, isGone, folders: runFoldersIn(folder) }).toEqual({
        isOpened: true,
        isAsked: true,
        code: INTERRUPTED_EXIT,
        pids: RUN_PROCESSES,
        isGone: true,
        folders: [],
      });
      // The normal end asks the agent's delete once its processes are ended; a forced end never got there.
      expect(linesOf(scene.asked)).toEqual([]);
      // Whether the agent had named its conversation yet, the reason recorded is the forced end.
      expect(conversationOf(scene)?.reason).toEndWith("a second stop signal ended the run");
      expect(lockOf(scene)).toBeUndefined();
    }),
  TEST_MS,
);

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
