import { expect, test } from "bun:test";
import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  stringField,
} from "../acp/acp-json.policy.ts";
import { folderNamesSync, readTextSync } from "../adapters/host-files/check-files.adapter.ts";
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
 * (`_check-run-scene.ts`). This protects that a stop signal ends the run through its own path at every moment the
 * run holds its lock, the moment it takes it included: the run writes its record, gives its lock back, so the next run
 * starts as if none had run, and exits 130, and one that came while the scenarios ran asks the agent's delete once;
 * that a run whose end fails part way still writes its record, saying why its conversation was not deleted; and that
 * the folder a forced end leaves is removed by the next check's start once that run is gone.
 */

const TEST_MS = 90_000;
const INTERRUPTED_EXIT = 130;
const WAIT_MS = 60_000;
const QUICK = { deleteMs: 100, isHanging: false };
const ENDS_WITHIN_MS = 10_000;
const SIGNAL_GAP_MS = 200;
const RUN_FOLDER = /^seatd-check-/u;
/** How long what a forced end left of the run is given to end by itself before the test ends it. */
const LINGER_MS = 5000;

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

/** The run's pid and the processes of it the note in a left run folder names, as pid and command line. */
function notedOf(runFolder: string): readonly { readonly pid: number; readonly args: string }[] | undefined {
  const note = parseJsonRecordLine(readTextSync(`${runFolder}/seatd-check-left.json`) ?? "");
  const pid = numberField(note, "pid");
  if (note === undefined || pid === undefined) {
    return undefined;
  }
  const rows = arrayField(note, "rows")
    .filter((row) => isJsonRecord(row))
    .map((row) => ({ pid: numberField(row, "pid") ?? 0, args: stringField(row, "args") ?? "" }));
  return [{ pid, args: "" }, ...rows];
}

/** The command line of the running process `pid`, or undefined when none runs. */
function argsOf(pid: number): string | undefined {
  const shown = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const args = shown.stdout.toString().trim();
  if (args === "") {
    return undefined;
  }
  return args;
}

/**
 * Ends what a forced end left running of the run in `runFolder`, as the person would, each only while its pid still
 * runs the command line the note gives; answers the command lines that were still running.
 */
function endNoted(runFolder: string): readonly string[] {
  const running = (notedOf(runFolder) ?? []).filter((row) => row.args !== "" && argsOf(row.pid) === row.args);
  for (const row of running) {
    process.kill(row.pid, "SIGKILL");
  }
  return running.map((row) => row.args);
}

/** Whether the run's process and every process the note in a left run folder names have ended. */
function isRunGone(runFolder: string): boolean {
  return notedOf(runFolder)?.every((row) => !isRunning(row.pid)) === true;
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
  "the folder a forced end leaves is removed by the next check's start once that run is gone",
  () =>
    inFolder("seatd-check-swept-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: QUICK, forgetMs: undefined, bun: process.execPath });
      const forced = startCheck(folder, scene);
      const own = `${scene.store}/conversations/${scene.id}.db`;
      const isOpened = await until(() => readTextSync(own) !== undefined, Date.now() + WAIT_MS);
      // The first ends the scenarios and starts closing the session, which takes seconds; the second lands in it.
      forced.kill("SIGTERM");
      await Bun.sleep(SIGNAL_GAP_MS);
      forced.kill("SIGTERM");
      const code = await exitWithin(forced, ENDS_WITHIN_MS);
      const left = runFoldersIn(folder);
      await until(() => left.every((name) => isRunGone(`${folder}/${name}`)), Date.now() + LINGER_MS);
      const lingering = left.flatMap((name) => endNoted(`${folder}/${name}`));
      if (lingering.length > 0) {
        process.stderr.write(
          `still running ${String(LINGER_MS)} ms after the forced end: ${lingering.join("; ")}\n`,
        );
      }
      const isGone = await until(
        () => left.every((name) => isRunGone(`${folder}/${name}`)),
        Date.now() + WAIT_MS,
      );

      expect({ isOpened, code, left: left.length, isGone }).toEqual({
        isOpened: true,
        code: INTERRUPTED_EXIT,
        left: 1,
        isGone: true,
      });
      await startCheck(folder, scene).exited;
      const remaining = runFoldersIn(folder);
      // The next run's own folder is removed at its end, unless a process of it outlived the end, as can happen under
      // load; then it is left with its own note, for the run after.
      const unnoted = remaining.filter(
        (name) => readTextSync(`${folder}/${name}/seatd-check-left.json`) === undefined,
      );

      expect({ isLeftRemoved: left.every((name) => !remaining.includes(name)), unnoted }).toEqual({
        isLeftRemoved: true,
        unnoted: [],
      });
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
