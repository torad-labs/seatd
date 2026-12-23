import { afterAll, expect, test } from "bun:test";
import {
  backgroundedCall,
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  recordedRows,
  rowsShownFor,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import {
  broughtTo,
  errorOf,
  type FirstLaunch,
  firstUseLaunched,
  laterUseAnswered,
  laterUseLaunched,
  namedWithNoLaunch,
  openCallShown,
  otherCallLaunched,
  otherCallShown,
  ROW_STATES,
  recordedLaunchOf,
  reusedWithEarlierShellAlive,
  SECOND_USE,
  SETTLE_MS,
  STOPPED,
  stopOf,
  turnCancelled,
  usedAgainAndLeftRunning,
  witnessOf,
} from "./_acp-launch-reuse-scene.ts";
import { commandRun } from "./_acp-launch-session-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { COMMAND, inReconnectScene, OPEN_CALL } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * A launch is its invocation's, and no name's. `agy` records a launch under its call's id and under the task of the
 * call's step; when it uses the id again and says the new use was left running as the task the earlier launch was
 * announced as, both names find the earlier launch, and neither makes it the new use's. The same is decided of the
 * new use's row on its own connection, after its `agy` is lost, and by the session that resumes it; whichever of the
 * two uses the witness was first asked for; and after the earlier use's row and a legitimate later launch's row are
 * gone from the record. A use whose own launch was witnessed at a step of its own is stopped as itself beside it.
 * Nor does a task's name give a call the launch the hook recorded for another call under that name, however late it
 * was recorded; and a use that began while what its id held could not be read is given no launch at all, since which
 * launch the earlier use left is then not known.
 * Through the real sessions, drawers, hook, shims, folders, leases and real shells: of each Stop, exactly the shell
 * it is of exits, and Desktop is told the list and the outcome that are so.
 */

afterAll(endOwned);

const DISPUTED = {
  subtype: "error",
  error: "stop_task: more than one command could belong to this task, so nothing was stopped",
};

const FIRST_LAUNCHES: readonly { readonly order: FirstLaunch; readonly asked: string }[] = [
  { order: "witnessed_first", asked: "the first use asked for it first" },
  { order: "ended_first", asked: "the second use the first asked for it" },
];

test.each(FIRST_LAUNCHES.flatMap((first) => ROW_STATES.map((state) => ({ ...first, state }))))(
  "a second use agy names by the first launch's task is never that launch's, $asked, its row $state: its Stop is refused before and after a legitimate later launch is stopped, and that launch's shell alone exits",
  async ({ order, state }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const earlier = await reusedWithEarlierShellAlive(scene, started, order);
        const witness = witnessOf(scene);
        // No hook announces the second use. `agy` answers it as left running as the task of the step the first
        // use's launch was announced at: the one launch recorded under that name is the first use's.
        scene.agySays(backgroundedCall());
        await waitUntil(() => rowsShownFor(scene, TASK).length === 1, "the second use's task");
        const disputed = taskRowId(scene.emitted, TASK);
        // The refusal is what the folder records of the row: no name is left that a launch could be looked up by.
        expect(await recordedLaunchOf(witness, disputed)).toBe("conflict");
        const later = await usedAgainAndLeftRunning(scene, started);

        const desktop = await broughtTo(state, scene, { witness, rows: [disputed, later.row] });
        expect(errorOf(await desktop.stop(disputed, "disputed-before"))).toEqual(DISPUTED);
        expect(listedNow(desktop)).toContain(disputed);
        expect(listedNow(desktop)).toContain(later.row);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(earlier.shell.pid)).toBe(true);
        expect(isProcessRunning(later.shell.pid)).toBe(true);

        expect(await stopOf(desktop, { ...later, requestId: "later" })).toEqual(STOPPED);
        // The later launch's row is gone from the record, as the first use's row is: neither loss gives the
        // disputed row a launch.
        expect(errorOf(await desktop.stop(disputed, "disputed-after"))).toEqual(DISPUTED);
        expect(endsOf(desktop, disputed)).toEqual([]);
        expect(listedNow(desktop)).toContain(disputed);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(earlier.shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each(["before", "after"])(
  "a background answer %s the turn ends replaces the command with a listed task that stops the real shell",
  async (when) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const original = await openCallShown(scene);
        const shell = await firstUseLaunched(witnessOf(scene), started);
        if (when === "after") {
          await turnCancelled(scene);
        }
        expect(listedNow(scene).includes(original)).toBe(when === "after");
        scene.agySays(backgroundedCall());
        await waitUntil(() => endsOf(scene, original).length === 1, "the call's answer");
        expect(rowsShownFor(scene, TASK)).toHaveLength(1);
        const row = taskRowId(scene.emitted, TASK);
        expect(listedNow(scene)).toContain(row);
        expect(listedNow(scene)).not.toContain(original);
        expect(await recordedRows(witnessOf(scene))).toContain(row);
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(await stopOf(scene, { row, shell, requestId: "stop-task" })).toEqual(STOPPED);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each(ROW_STATES)(
  "a delayed step-7 answer after step 8 launches on the next prompt leaves step 8 open: each task stops only its own shell, rows %s",
  async (state) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const original = await openCallShown(scene);
        const witness = witnessOf(scene);
        const shell = await firstUseLaunched(witness, started);
        await turnCancelled(scene);
        await scene.begin("second");
        scene.agySays(commandRun(OPEN_CALL, COMMAND));
        await waitUntil(() => rowsShownFor(scene, SECOND_USE).length === 1, "the second use's row");
        const second = taskRowId(scene.emitted, SECOND_USE);
        const nextShell = await laterUseLaunched(scene, started);
        scene.agySays(backgroundedCall());
        await waitUntil(
          () => endsOf(scene, original).length + endsOf(scene, second).length > 0,
          "the answer to step 7",
        );
        expect(endsOf(scene, second)).toEqual([]);
        expect(await recordedRows(witness)).toContain(second);
        const first = { row: taskRowId(scene.emitted, TASK), shell };
        expect(listedNow(scene)).toContain(first.row);
        expect(isProcessRunning(nextShell.pid)).toBe(true);

        const later = { shell: nextShell, row: await laterUseAnswered(scene) };
        const desktop = await broughtTo(state, scene, { witness, rows: [first.row, later.row] });
        expect(await stopOf(desktop, { ...first, requestId: "first" })).toEqual(STOPPED);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(later.shell.pid)).toBe(true);
        expect(listedNow(desktop)).toContain(later.row);
        expect(await stopOf(desktop, { ...later, requestId: "later" })).toEqual(STOPPED);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each(ROW_STATES)(
  "a call agy named as a task, under whose name the hook then records another call's launch, is never given that launch, its row %s: its Stop is refused and told no end, the other call's one shell runs on, and that call's own Stop ends it",
  async (state) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        await openCallShown(scene);
        const witness = witnessOf(scene);
        // `agy` answers the call as left running as the task of its step, while nothing is recorded under that
        // name. The hook is then asked about another call at that step: the task's name now finds that call's launch.
        const named = await namedWithNoLaunch(scene);
        const shell = await otherCallLaunched(scene, started);

        // Asked on its own connection, before `agy` has said a word of the other call: the launch its task's name
        // finds was recorded for another call, so the row is of no launch, and its record says so from here on.
        expect(errorOf(await scene.stop(named, "named-live"))).toEqual(DISPUTED);
        expect(await recordedLaunchOf(witness, named)).toBe("conflict");
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
        // The other call keeps its launch: its row, once `agy` announces it, is bound to it. The turn is then
        // interrupted under that call, whose row stays shown.
        const other = { row: await otherCallShown(scene), shell };
        await turnCancelled(scene);
        await scene.begin("go on");

        const desktop = await broughtTo(state, scene, { witness, rows: [named, other.row] });
        expect(errorOf(await desktop.stop(named, "named"))).toEqual(DISPUTED);
        expect(endsOf(desktop, named)).toEqual([]);
        expect(listedNow(desktop)).toContain(named);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);

        expect(await stopOf(desktop, { ...other, requestId: "other" })).toEqual(STOPPED);
        expect(endsOf(desktop, named)).toEqual([]);
        expect(listedNow(desktop)).toContain(named);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each(ROW_STATES)(
  "a second use that begins while what its id holds cannot be read is of no launch for good, its row %s: named by the first launch's task once the record reads again, its Stop is refused, the first use's shell runs on, and a later use is stopped as itself",
  async (state) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        // The first use's launch is recorded under the id after its reported end, and the record cannot be read
        // while the id is used again: which launch the first use left is not known when the second use begins.
        const earlier = await reusedWithEarlierShellAlive(scene, started, "ended_first", "unread");
        const witness = witnessOf(scene);
        // The record reads again. `agy` answers the second use as left running as the task the first use's launch
        // was announced as: the name finds that launch, which no invocation holds.
        scene.agySays(backgroundedCall());
        await waitUntil(() => rowsShownFor(scene, TASK).length === 1, "the second use's task");
        const refused = taskRowId(scene.emitted, TASK);
        expect(await recordedLaunchOf(witness, refused)).toBe("conflict");
        const later = await usedAgainAndLeftRunning(scene, started);

        const desktop = await broughtTo(state, scene, { witness, rows: [refused, later.row] });
        expect(errorOf(await desktop.stop(refused, "refused"))).toEqual(DISPUTED);
        expect(endsOf(desktop, refused)).toEqual([]);
        expect(listedNow(desktop)).toContain(refused);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(earlier.shell.pid)).toBe(true);
        expect(isProcessRunning(later.shell.pid)).toBe(true);

        // A use whose own launch was witnessed at a step of its own, after the record read again, is its own.
        expect(await stopOf(desktop, { ...later, requestId: "later" })).toEqual(STOPPED);
        expect(errorOf(await desktop.stop(refused, "refused-after"))).toEqual(DISPUTED);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(earlier.shell.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
