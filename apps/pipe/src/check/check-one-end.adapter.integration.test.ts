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
  promptedBy,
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
 * that refuses to end, and the agent's delete if it was asked, removes the run's folder, exits 130 and records the
 * end that happened, whichever came first, the second signal or the delete; and that a run whose end fails part way
 * still writes its record, saying why its conversation was not deleted.
 */

const TEST_MS = 90_000;
const INTERRUPTED_EXIT = 130;
const WAIT_MS = 60_000;
/** A bound of the run's own that the test never reaches: only the stop signal ends the run it is given to. */
const UNBOUND_MS = 600_000;
/** The run's start and scenario bounds, far past the test: only a stop signal, or what the test does, ends the run. */
const UNBOUND: { readonly startMs: number; readonly scenarioMs: number } = {
  startMs: UNBOUND_MS,
  scenarioMs: UNBOUND_MS,
};
const QUICK = { deleteMs: 100, isHanging: false };
const RUN_FOLDER = /^seatd-check-/u;
/** The run's processes the test knows by pid: the agent, its recorder and the translator. */
const RUN_PROCESSES = 3;
/**
 * An agent whose ACP side ignores every stop signal and the end of its input, and whose delete never ends by itself:
 * only a kill ends either, so whatever the run did when the second signal came, only the forced end ends it.
 */
const STUBBORN: DeleteWay = { ...QUICK, isStubborn: true, isHeld: true };
/** The delete's bound in the forced run: far past the test, so that only a kill ends the held delete. */
const HELD_FORGET_MS = 600_000;
/** What the record says when the second signal came before the delete was asked. */
const NEVER_ASKED = "a second stop signal ended the run";
/** What the record says when it came while the delete ran. */
const ASKED_RUNNING =
  "a second stop signal ended the run before the agent's delete finished, so whether it removed the conversation is not known";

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

/** The pids the scripted agent's delete noted, one for each delete asked. */
function deletePidsOf(pidsFile: string): readonly number[] {
  return linesOf(pidsFile).flatMap((line) => {
    if (Array.isArray(line) && line[0] === "delete" && typeof line[1] === "number") {
      return [line[1]];
    }
    return [];
  });
}

/** One of the two histories a forced end can have: what the agent's delete was asked, and what the run records. */
interface History {
  readonly name: string;
  readonly asked: readonly unknown[];
  readonly reason: string;
}

/** The history a forced end of a run on conversation `id` had, by how many deletes it asked; none for any other. */
function historyOf(id: string, asked: readonly unknown[]): History | undefined {
  const histories: readonly History[] = [
    { name: "before the delete was asked", asked: [], reason: NEVER_ASKED },
    {
      name: "while the delete ran",
      asked: [["conversations", "clean", "--yes", id]],
      reason: ASKED_RUNNING,
    },
  ];
  return histories.find((one) => one.asked.length === asked.length);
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
  "two stop signals end every process of the run, even an agent and a delete that refuse to end, whichever came first",
  () =>
    inFolder("seatd-check-forced-end-test-", async (folder) => {
      const scene = await forgetScene(folder, {
        way: STUBBORN,
        forgetMs: HELD_FORGET_MS,
        bun: process.execPath,
        bounds: UNBOUND,
      });
      const forced = startCheck(folder, scene);
      // The first signal is sent once the agent has been sent the first scenario's message, and the run's own bounds
      // are far away, so the run is in the scenarios however slowly the test goes on, and nothing but the signals ends it.
      const isPrompted = await promptedBy(scene, Date.now() + WAIT_MS);
      const pids = runPidsOf(scene.pids);
      // The second is sent only once the run said it took the first, so the two are never taken as one. It lands
      // either before the normal end asked the delete or while that delete, which never ends by itself, runs.
      forced.kill("SIGTERM");
      const isStopping = await until(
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
      const asked = linesOf(scene.asked);
      const ended = [...pids, ...deletePidsOf(scene.pids)];
      // Nothing of these ends by itself, so each being gone is the forced end's kill, seen once the system took it.
      const isGone = await until(() => ended.every((pid) => !isRunning(pid)), Date.now() + WAIT_MS);
      const history = historyOf(scene.id, asked);
      process.stderr.write(`the second stop signal came ${history?.name ?? "in neither history"}\n`);

      expect({
        isPrompted,
        isStopping,
        code,
        pids: pids.length,
        isGone,
        folders: runFoldersIn(folder),
      }).toEqual({
        isPrompted: true,
        isStopping: true,
        code: INTERRUPTED_EXIT,
        pids: RUN_PROCESSES,
        isGone: true,
        folders: [],
      });
      expect(lockOf(scene)).toBeUndefined();
      expect(history).toBeDefined();
      expect(asked).toEqual(history?.asked ?? ["neither history"]);
      expect(conversationOf(scene)?.reason).toEndWith(history?.reason ?? "neither history");
    }),
  TEST_MS,
);

test(
  "a stop signal while the scenarios run writes the record, gives the lock back and exits 130",
  () =>
    inFolder("seatd-check-stopped-test-", async (folder) => {
      // The run's own bounds on its start and on a scenario are far past the test, so that nothing but the stop signal
      // ends it, however slowly the agent starts.
      const scene = await forgetScene(folder, {
        way: QUICK,
        forgetMs: undefined,
        bun: process.execPath,
        bounds: UNBOUND,
      });
      const check = startCheck(folder, scene);
      // The signal is sent once the agent has been sent the first scenario's message: the run has seen the conversation
      // open and is waiting on the scenario, so it ends through the scenarios' path, not before they began.
      const isPrompted = await promptedBy(scene, Date.now() + WAIT_MS);
      check.kill("SIGINT");

      expect({ isPrompted, code: await exitWithin(check, WAIT_MS) }).toEqual({
        isPrompted: true,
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
      const scene = await forgetScene(folder, {
        way: QUICK,
        forgetMs: undefined,
        bun: process.execPath,
        bounds: UNBOUND,
      });
      try {
        const check = startCheck(folder, scene);
        // The run is in the scenarios once the agent has been sent the first message, and its bounds are far away, so
        // it ends only by the stop signal sent after the folder can no longer be changed, however slowly the test goes.
        const isPrompted = await promptedBy(scene, Date.now() + WAIT_MS);
        // The run's folder is in this one: once it cannot be changed, removing the run's folder fails.
        await Bun.$`chmod 500 ${folder}`;
        check.kill("SIGINT");

        expect({ isPrompted, hasEnded: (await exitWithin(check, WAIT_MS)) !== undefined }).toEqual({
          isPrompted: true,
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
