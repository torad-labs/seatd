import { afterAll, expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { commandRun } from "./_acp-launch-session-scene.ts";
import {
  commandAllowedBySession,
  commandCall,
  heard,
  isProcessRunning,
  ownGroup,
  recorded,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned, waitFor } from "./_acp-owned-processes.ts";
import { CONVERSATION, inReconnectScene, OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { startedUnder } from "./_acp-reconnect-shells.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import { cameTo } from "./_acp-stop-outcome.ts";
import { rowsShownOf } from "./_acp-task-rows.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * A Desktop command `stop_task` is answered by the connection that was live when it was asked, and that connection
 * may be lost while the stop still waits to see its command end. Nothing stands in for any part here: the session,
 * each connection's own witness, hook, shims and stop, and a real shell that says each signal it is sent. The control
 * is answered once, never with a success for an exit nobody saw; the command is signalled once; and the call the new
 * connection runs under the same id is a row of its own, which that stop never ends.
 */

afterAll(endOwned);

/** Says each stop signal it is sent, and goes on. */
/** What Desktop is told the second connection's call under: the command left running keeps the id `agy` gave both. */
const SECOND_CALL = `${OPEN_CALL}_r1`;
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
const STOP_TEST_MS = 30_000;
const NOT_YET_STOPPED = cameTo("pending");

function rowsShownFor(scene: ReconnectScene, toolUseId: string): readonly unknown[] {
  return rowsShownOf(scene.emitted, toolUseId);
}

function endsOf(scene: ReconnectScene, row: unknown): readonly JsonRecord[] {
  return scene.emitted.filter((line) => line.subtype === "task_notification" && line.task_id === row);
}

function repliesTo(scene: ReconnectScene, row: string): readonly JsonRecord[] {
  return scene.emitted.filter((line) => findControlReply([line], `stop-${row}`) !== undefined);
}

test(
  "a Stop still waiting to see its command end when agy is lost is answered once with its row listed again, signals once, and ends nothing of the call the next agy runs under the same id",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        await scene.begin("first");
        scene.agySays(commandRun(OPEN_CALL, COUNTING));
        await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first connection's call");
        const [old] = scene.witnesses;
        if (old === undefined) {
          throw new Error("the first connection has no witness");
        }
        const line = await commandAllowedBySession(old, commandCall(OPEN_CALL, COUNTING, CONVERSATION));
        const shell = startedUnder(old, started, { command: line });
        started.push(ownGroup(process, shell));
        const said = heard(shell);
        await said.until("ready");
        await recorded(old, OPEN_CALL);
        const row = taskRowId(scene.emitted, OPEN_CALL);

        // The stop is asked and not awaited: it signals the command, which goes on, and waits to see it end.
        const answered = scene.stop(row);
        await said.until("term");
        scene.crashAgy(0);
        expect(await answered).toMatchObject(NOT_YET_STOPPED);
        await waitFor(
          async () => !(await Bun.file(`${old.dir}/.agents/hooks.json`).exists()),
          "the dead connection's hook go",
          () => scene.isOver(),
        );
        // Desktop ends the row on success, and its command runs on without its connection.
        expect(listedRowsOf(scene.emitted)).toContain(row);

        // The conversation goes on in a new `agy`, which runs a call under the very id the old one stopped. The
        // command left running keeps that id, so Desktop is told the new call under another (`faceIdOf`).
        await scene.begin("second");
        scene.agySays(commandRun(OPEN_CALL, COUNTING));
        await waitUntil(() => rowsShownFor(scene, SECOND_CALL).length > 0, "the second connection's call");
        const next = taskRowId(scene.emitted, SECOND_CALL);
        expect(next).not.toBe(row);
        expect(new Set(rowsShownFor(scene, OPEN_CALL))).toEqual(new Set([row]));
        // Pressing Stop on that new call's row, which no shell runs yet, reaches nothing of the old command.
        expect(await scene.stop(next)).toMatchObject(cameTo("unidentified"));

        expect(repliesTo(scene, row)).toHaveLength(1);
        expect(endsOf(scene, next)).toEqual([]);
        expect(endsOf(scene, row).map((ended) => ended.status)).not.toContain("completed");
        expect(isProcessRunning(shell.pid)).toBe(true);
        // The test's own end of it, long after the stop answered: nothing of seatd-pipe's forced it.
        endEach(started.splice(0));
        expect((await said.rest()).split("\n").filter((word) => word === "term")).toHaveLength(1);
      } finally {
        endEach(started);
      }
    });
  },
  STOP_TEST_MS,
);
