import { afterAll, expect, test } from "bun:test";
import {
  backgroundedCall,
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  recordedRows,
  rowsShownFor,
} from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import {
  broughtTo,
  type FirstLaunch,
  firstUseLaunched,
  laterUseAnswered,
  laterUseLaunched,
  namedWithNoLaunch,
  openCallShown,
  otherCallLaunched,
  otherCallShown,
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
import { cameTo } from "./_acp-stop-outcome.ts";
import { leftRowsOf } from "./_acp-task-rows.ts";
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
 * it is of exits, and Desktop is told the list and the outcome that are so. Each is asked in the session resumed, which
 * decides by what the live connection recorded; the ownership matrix (`acp-ownership-named.service.integration.test.ts`)
 * plays the same reuse in every state of the row and judges who is signalled.
 */

afterAll(endOwned);

const DISPUTED = cameTo("ambiguous");

const FIRST_LAUNCHES: readonly [FirstLaunch, "read" | "unread"][] = [
  ["witnessed_first", "read"],
  ["ended_first", "read"],
  ["ended_first", "unread"],
];

test(
  "a reused id never inherits a launch under its task name, before or after stopping its legitimate successor",
  async () => {
    for (const [order, record] of FIRST_LAUNCHES) {
      const label = `${order}, id record ${record} at reuse`;
      await inReconnectScene(async (scene) => {
        const started: End[] = [];
        try {
          const earlier = await reusedWithEarlierShellAlive(scene, started, order, record);
          const witness = witnessOf(scene);

          // The id record is readable again. No hook announces this second use, but the
          // task name agy gives it finds the earlier use's launch.
          const disputed = await namedWithNoLaunch(scene);
          expect(await recordedLaunchOf(witness, disputed), label).toBe("conflict");
          const later = await usedAgainAndLeftRunning(scene, started);
          const desktop = await broughtTo("resumed", scene, { witness, rows: [disputed, later.row] });
          expect(await desktop.stop(disputed, "disputed-before"), label).toMatchObject(DISPUTED);
          expect(endsOf(desktop, disputed), label).toEqual([]);
          expect(listedNow(desktop), label).toContain(disputed);
          expect(listedNow(desktop), label).toContain(later.row);
          await Bun.sleep(SETTLE_MS);
          expect(isProcessRunning(earlier.shell.pid), label).toBe(true);
          expect(isProcessRunning(later.shell.pid), label).toBe(true);
          expect(await stopOf(desktop, { ...later, requestId: "later" }), label).toEqual(STOPPED);

          // Losing the legitimate row must not give a launch to the disputed row.
          expect(await desktop.stop(disputed, "disputed-after"), label).toMatchObject(DISPUTED);
          expect(endsOf(desktop, disputed), label).toEqual([]);
          expect(listedNow(desktop), label).toContain(disputed);
          await Bun.sleep(SETTLE_MS);
          expect(isProcessRunning(earlier.shell.pid), label).toBe(true);
        } finally {
          endEach(started);
        }
      });
    }
  },
  CARRIED_TEST_MS,
);

test(
  "a background answer after the turn ends replaces the command with a listed task that stops the real shell",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const original = await openCallShown(scene);
        const shell = await firstUseLaunched(witnessOf(scene), started);
        expect(listedNow(scene)).not.toContain(original);
        await turnCancelled(scene);
        expect(listedNow(scene)).toContain(original);
        scene.agySays(backgroundedCall());
        await waitUntil(() => endsOf(scene, original).length === 1, "the call's answer");
        // The answer came after the turn, so no result names the task: Desktop knows its row by the call alone.
        const [row = "", ...others] = leftRowsOf(scene.emitted, OPEN_CALL);
        expect(others).toEqual([]);
        expect(row).not.toBe("");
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

test(
  "a delayed step-7 answer after step 8 launches on the next prompt leaves step 8 open: each task stops only its own shell",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const original = await openCallShown(scene);
        const witness = witnessOf(scene);
        const shell = await firstUseLaunched(witness, started);
        await turnCancelled(scene);
        const owner = (await scene.agy()).pid;
        await scene.begin("second");
        expect((await scene.agy()).pid).toBe(owner);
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
        const first = { row: leftRowsOf(scene.emitted, OPEN_CALL).at(-1) ?? "", shell };
        expect(first.row).not.toBe("");
        expect(listedNow(scene)).toContain(first.row);
        expect(isProcessRunning(nextShell.pid)).toBe(true);

        const later = { shell: nextShell, row: await laterUseAnswered(scene) };
        const desktop = await broughtTo("resumed", scene, { witness, rows: [first.row, later.row] });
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

test(
  "a call agy named as a task, under whose name the hook then records another call's launch, is never given that launch, live or resumed: its Stop is refused and told no end, the other call's one shell runs on, and that call's own Stop ends it",
  async () => {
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
        expect(await scene.stop(named, "named-live")).toMatchObject(DISPUTED);
        expect(await recordedLaunchOf(witness, named)).toBe("conflict");
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
        // The other call keeps its launch: its row, once `agy` announces it, is bound to it. The turn is then
        // interrupted under that call, whose row stays shown.
        const other = { row: await otherCallShown(scene), shell };
        await turnCancelled(scene);
        await scene.begin("go on");

        const desktop = await broughtTo("resumed", scene, { witness, rows: [named, other.row] });
        expect(await desktop.stop(named, "named")).toMatchObject(DISPUTED);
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
