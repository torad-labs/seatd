import { afterAll, expect, test } from "bun:test";
import {
  backgroundedCall,
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  lose,
  rowsShownFor,
  shownTimes,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import {
  errorOf,
  type FirstLaunch,
  firstUseLaunched,
  recordedLaunchOf,
  reusedWithEarlierShellAlive,
  SECOND_USE,
  SETTLE_MS,
  turnCancelled,
  usedAgainAndLeftRunning,
  witnessOf,
} from "./_acp-launch-reuse-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene, OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import type { Launched } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField } from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * A launch is its invocation's, and no name's. `agy` records a launch under its call's id and under the task of the
 * call's step; when it uses the id again and says the new use was left running as the task the earlier launch was
 * announced as, both names find the earlier launch, and neither makes it the new use's. The same is decided of the
 * new use's row on its own connection, after its `agy` is lost, and by the session that resumes it; whichever of the
 * two uses the witness was first asked for; and after the earlier use's row and a legitimate later launch's row are
 * gone from the record. A use whose own launch was witnessed at a step of its own is stopped as itself beside it.
 * Through the real sessions, drawers, hook, shims, folders, leases and real shells: of each Stop, exactly the shell
 * it is of exits, and Desktop is told the list and the outcome that are so.
 */

afterAll(endOwned);

const DISPUTED = {
  subtype: "error",
  error: "stop_task: more than one command could belong to this task, so nothing was stopped",
};

/** Where the rows are when Desktop asks: on their connection, after its `agy` is lost, or in the session resumed. */
type RowState = "live" | "detached" | "resumed";
const ROW_STATES: readonly RowState[] = ["live", "detached", "resumed"];

/** Brings the rows to `state`, and answers the session Desktop then asks. */
async function broughtTo(
  state: RowState,
  scene: ReconnectScene,
  at: { readonly witness: LaunchWitness; readonly rows: readonly string[] },
): Promise<ReconnectScene> {
  if (state === "live") {
    return scene;
  }
  await lose(scene, at.witness);
  if (state === "detached") {
    return scene;
  }
  const resumed = await scene.resumed();
  resumed.say("go on");
  await waitUntil(
    () => at.rows.every((row) => shownTimes(resumed, row) === 1),
    "the resumed session to show the rows",
  );
  return resumed;
}

/** What became of a Stop of Desktop's: its answer, what ended `shell`, the ends the row was told, and the list. */
interface StopOutcome {
  readonly answer: unknown;
  readonly signal: Launched["signalCode"];
  readonly ends: readonly unknown[];
  readonly isListed: boolean;
}

/** A Stop that took effect: the row's own shell was ended by the stop's signal, and the row is told so and gone. */
const STOPPED: StopOutcome = { answer: "success", signal: "SIGTERM", ends: ["stopped"], isListed: false };

/** Desktop stops a row whose own launch is `shell`. A Stop that is answered as done is waited on until it shows. */
async function stopOf(
  desktop: ReconnectScene,
  stop: { readonly row: string; readonly shell: Launched; readonly requestId: string },
): Promise<StopOutcome> {
  const answer = recordField(await desktop.stop(stop.row, stop.requestId), "response")?.subtype;
  if (answer === "success") {
    await stop.shell.exited;
    await waitUntil(() => endsOf(desktop, stop.row).length === 1, "the stopped row's end");
    await waitUntil(() => !listedNow(desktop).includes(stop.row), "the stopped row leave the list");
  }
  return {
    answer,
    signal: stop.shell.signalCode,
    ends: endsOf(desktop, stop.row).map((end) => end.status),
    isListed: listedNow(desktop).includes(stop.row),
  };
}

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
        await scene.agentSays(backgroundedCall());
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

test.each(ROW_STATES)(
  "a first use still shown, and bound to its launch, keeps it when a second use is named by that launch's task, its row %s: no task is shown for the second use, and each Stop ends its own shell alone",
  async (state) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        await scene.leaveNextPromptOpen();
        scene.say("first");
        await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first use's row");
        const witness = witnessOf(scene);
        const first = {
          row: taskRowId(scene.emitted, OPEN_CALL),
          shell: await firstUseLaunched(witness, started),
        };
        // The turn is interrupted under the call, whose row stays shown; `agy` then uses the id again, and answers
        // that use as left running as the task the first use's launch was announced as.
        await turnCancelled(scene);
        scene.say("second");
        await waitUntil(() => rowsShownFor(scene, SECOND_USE).length === 1, "the second use's row");
        const second = taskRowId(scene.emitted, SECOND_USE);
        await scene.agentSays(backgroundedCall());
        await waitUntil(() => endsOf(scene, second).length === 1, "the second use's reported end");
        expect(rowsShownFor(scene, TASK)).toEqual([]);
        expect(await recordedLaunchOf(witness, first.row)).not.toBe("conflict");
        const later = await usedAgainAndLeftRunning(scene, started);

        const desktop = await broughtTo(state, scene, { witness, rows: [first.row, later.row] });
        expect(rowsShownFor(desktop, TASK)).toEqual([]);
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
