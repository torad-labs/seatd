import { afterAll, expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { inSessionScene, type SessionScene, served, taskOf } from "./_acp-launch-session-scene.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { heard, isProcessRunning, ownGroup, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField } from "./acp-json.policy.ts";

/*
 * A command `agy` left running that is seen gone, of which `agy` reports no end in time. Its row is not left listed
 * for good: once a Stop has found it gone, or the watch of a Stop that may or may not have signalled it has, `agy` is
 * left a moment to report, and then the row is told once that it no longer runs and leaves the list. It is told no
 * terminal status, and is never called stopped: nothing here is known to have stopped it. What `agy` reports of it
 * after all is its end. Through the real session, drawer, connection stop and watch, hook, shims and real shells.
 */

afterAll(endOwned);

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
const FAILURE_CODE = 3;
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Longer than the wait of no length the session is given here, so what was seen has been drawn. */
const DRAWN_MS = 50;
const GONE = "No longer running; its outcome was not reported.";

/** The rows of Desktop's latest background list. */
function listedNow(world: SessionScene): readonly unknown[] {
  const latest = world.emitted.findLast((frame) => frame.subtype === "background_tasks_changed");
  return arrayField(latest, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

/** What the row said of itself: each summary Desktop was given for it, in order. */
function saidOf(world: SessionScene, row: string): readonly unknown[] {
  return world.emitted
    .filter((frame) => frame.subtype === "task_progress" && frame.task_id === row)
    .map((frame) => frame.summary);
}

function errorOf(world: SessionScene, requestId: string): JsonRecord | undefined {
  return recordField(findControlReply(world.emitted, requestId), "response");
}

test("a command that ended by itself, of which agy reports nothing in time, is retired after a Stop found it gone: told once that it no longer runs, listed no longer, never stopped, and told agy's later report as its end", async () => {
  await inSessionScene(async (world) => {
    const shell = await served(world, {
      callId: "call-a",
      step: STEP,
      command: `echo ready; exit ${FAILURE_CODE}`,
    });
    expect(await shell.exited).toBe(FAILURE_CODE);
    const row = taskRowId(world.emitted, taskOf(STEP));
    await world.stop(row, "stop-1");
    expect(errorOf(world, "stop-1")).toMatchObject({
      subtype: "error",
      error: "stop_task: the command is no longer running",
    });

    await waitUntil(() => listedNow(world).length === 0, "the row's retirement");
    await Bun.sleep(DRAWN_MS);
    expect(world.ends(STEP)).toEqual([]);
    expect(saidOf(world, row)).toEqual([GONE]);
    expect(shell.signalCode).toBeNull();
    // A report that comes after is the command's own outcome: the row's one end, and no row comes back.
    world.endTask(STEP, "failed");
    await waitUntil(() => world.ends(STEP).length > 0, "agy's late report told");
    expect(world.ends(STEP)).toEqual(["failed"]);
    expect(listedNow(world)).toEqual([]);
  });
});

test("a command that ends after a Stop that may or may not have signalled it, of which agy reports nothing, is retired the same way and is never called stopped", async () => {
  await inSessionScene(
    async (world) => {
      const shell = await served(world, { callId: "call-a", step: STEP, command: COUNTING });
      const endGroup = ownGroup(process, shell);
      try {
        const said = heard(shell);
        await said.until("ready");
        // An earlier stop of its launch left its intent, and no word that the signal was sent.
        await intentLeftIn(world.scene.witness.dir);
        const row = taskRowId(world.emitted, taskOf(STEP));
        await world.stop(row, "stop-1");
        expect(errorOf(world, "stop-1")).toMatchObject({ subtype: "error" });
        await Bun.sleep(DRAWN_MS);
        // While it runs it is sent nothing, told no end, and stays listed.
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(listedNow(world)).toEqual([row]);
        expect(saidOf(world, row)).toEqual([]);

        endGroup();
        await shell.exited;
        expect((await said.rest()).split("\n").filter((line) => line === "term")).toEqual([]);
        await waitUntil(() => listedNow(world).length === 0, "the row's retirement");
        await Bun.sleep(DRAWN_MS);
        expect(world.ends(STEP)).toEqual([]);
        expect(saidOf(world, row)).toEqual([GONE]);
        expect(world.logs.filter((line) => line.includes("stop_task settled"))).toEqual([
          `seatd-pipe: stop_task settled (request=stop-1 generation=unknown task=${taskOf(STEP)} owner=command outcome=seen_ended)`,
        ]);
      } finally {
        endGroup();
      }
    },
    { observeMs: AT_ONCE_MS },
  );
});
