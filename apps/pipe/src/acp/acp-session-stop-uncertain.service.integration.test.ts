import { afterAll, expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { inSessionScene, served, taskOf } from "./_acp-launch-session-scene.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { heard, isProcessRunning, ownGroup, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

/*
 * What Desktop is told of a `stop_task` of a command an earlier stop may or may not have signalled: a translator
 * wrote down that it was about to send the signal and ended before saying it had. Through the real session, drawer,
 * connection stop, hook, shims and a real shell that says each signal it is sent. The signal is not sent again, the
 * reply does not say it was sent, and the row's one end is what `agy` reports the command did, never "stopped".
 */

afterAll(endOwned);

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Long enough for a signal that was sent to have been said by the job. */
const SETTLE_MS = 300;
/** Long enough that what `agy` reports once the command is gone comes before the row would be retired unreported. */
const AGY_FIRST_MS = 5000;
const UNCERTAIN =
  "stop_task: an earlier stop of this command was begun and it is not known whether SIGTERM was sent, " +
  "so it was not sent again; the command stays listed until it ends, and seatd-pipe does not force it";

/** The rows listed to Desktop in the frame written right after `reply`; none when that frame is no list. */
function listedAfter(
  emitted: readonly JsonRecord[],
  reply: JsonRecord | undefined,
): readonly unknown[] | undefined {
  const next = emitted[emitted.indexOf(reply ?? {}) + 1];
  if (reply === undefined || next?.subtype !== "background_tasks_changed") {
    return undefined;
  }
  return arrayField(next, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

/** What the session logged of the stop `stop-1`: its answer, and what its watch came to see. */
function stopLogsOf(logs: readonly string[]): readonly string[] {
  return logs.filter((line) => line.startsWith("seatd-pipe: stop_task ") && line.includes("request=stop-1 "));
}

/**
 * Waits for the stop's watch to say what it saw of the command. The watch looks at the group again after a wait that
 * doubles each time, so when it sees a command gone is its own affair: a test waits for its word, not for a time.
 */
async function watchSettled(logs: readonly string[]): Promise<void> {
  await waitUntil(
    () => stopLogsOf(logs).some((line) => line.includes("stop_task settled ")),
    "the stop's watch to say what became of the command",
  );
}

test("a stop of a command whose earlier stop may or may not have been sent says so, sends nothing, lists the row again, and the row ends as agy reports, never as stopped", async () => {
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
        const reply = findControlReply(world.emitted, "stop-1");
        expect(recordField(reply, "response")).toEqual({
          subtype: "error",
          ...wireObject([["request_id", "stop-1"]]),
          error: UNCERTAIN,
        });
        // The row Desktop took for stopped when Stop was pressed is listed to it again at once.
        expect(listedAfter(world.emitted, reply)).toEqual([row]);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(world.ends(STEP)).toEqual([]);

        // The command ends, by the test's hand. The watch of an uncertain stop claims no stop: `agy` is left its
        // moment to report the command's own outcome.
        endGroup();
        await shell.exited;
        expect((await said.rest()).split("\n").filter((line) => line === "term")).toEqual([]);
        await watchSettled(world.logs);
        expect(world.ends(STEP)).toEqual([]);
        // `agy` says it failed. A stop known to have been sent would explain that; this one is not known to have.
        world.endTask(STEP, "failed");
        expect(world.ends(STEP)).toEqual(["failed"]);
        expect(stopLogsOf(world.logs)).toEqual([
          `seatd-pipe: stop_task answered (request=stop-1 generation=unknown task=${taskOf(STEP)} owner=command outcome=uncertain reply=error)`,
          `seatd-pipe: stop_task settled (request=stop-1 generation=unknown task=${taskOf(STEP)} owner=command outcome=seen_ended)`,
        ]);
      } finally {
        endGroup();
      }
    },
    // `agy` is left long enough to report: with no report at all the row is retired unreported
    // (`acp-session-stop-unreported.service.integration.test.ts`).
    { observeMs: AT_ONCE_MS, stopSettleMs: AGY_FIRST_MS },
  );
});

test("when agy reports the command's end before the watch of such a stop has seen the command gone, the row ends once, as agy said, and what the watch sees after adds no end", async () => {
  await inSessionScene(
    async (world) => {
      const shell = await served(world, { callId: "call-a", step: STEP, command: COUNTING });
      const endGroup = ownGroup(process, shell);
      try {
        await heard(shell).until("ready");
        await intentLeftIn(world.scene.witness.dir);
        const row = taskRowId(world.emitted, taskOf(STEP));
        await world.stop(row, "stop-1");
        expect(stopLogsOf(world.logs)).toHaveLength(1);
        // `agy` reports while the command still runs: the watch cannot have seen it gone.
        world.endTask(STEP, "failed");
        expect(world.ends(STEP)).toEqual(["failed"]);

        endGroup();
        await shell.exited;
        await watchSettled(world.logs);
        expect(world.ends(STEP)).toEqual(["failed"]);
        expect(stopLogsOf(world.logs)).toEqual([
          `seatd-pipe: stop_task answered (request=stop-1 generation=unknown task=${taskOf(STEP)} owner=command outcome=uncertain reply=error)`,
          `seatd-pipe: stop_task settled (request=stop-1 generation=unknown task=${taskOf(STEP)} owner=command outcome=seen_ended)`,
        ]);
      } finally {
        endGroup();
      }
    },
    { observeMs: AT_ONCE_MS, stopSettleMs: AGY_FIRST_MS },
  );
});
