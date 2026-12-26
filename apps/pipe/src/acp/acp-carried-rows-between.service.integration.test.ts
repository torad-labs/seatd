import { afterAll, expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import {
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  lose,
  lostWithCommand,
  saidOf,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { inCarriedWorld, SERVE } from "./_acp-carried-scene.ts";
import { createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy } from "./_acp-fake-connection.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { repliesTo, stopLine } from "./_acp-stop-connection-scene.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import { answerStopQuestion } from "./_acp-stop-question.ts";
import { untilGroupGone } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import type { TaskPrinted } from "./acp-context.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { CarriedLaunches } from "./acp-session-deps.types.ts";
import { STOP_SETTLE_MS } from "./acp-session-stop.policy.ts";

/*
 * What Desktop is told of commands that outlived their connection while no `agy` is open: after the connection was
 * lost and before another opened, which may never happen. Desktop replaces its list of running rows with each one
 * it is given, so every list written then holds every carried row not yet ended, whether or not a later connection
 * has drawn it; and a row is found by its own record, however many rows its folder records. Through the real session,
 * witnesses, folders, leases, hook, shims and a real shell.
 */

afterAll(endOwned);

/** More rows than a folder's listing was once cut off at. */
const MANY_ROWS = 300;
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;

const UNCERTAIN =
  "stop_task: it is not known whether this command was asked to end before, so nothing was sent now; " +
  "press Stop again to choose what happens to it";
const GONE = "No longer running; its outcome was not reported.";

/** The digits of the last part of a row's id. */
const ID_TAIL = 12;
const PRINTED_BYTES = 40;

/** A row of a command no launch was witnessed for, as the session records one, by a number of its own. */
function fillerRow(index: number): string {
  return `acp-task-00000000-0000-4000-9000-${String(index).padStart(ID_TAIL, "0")}`;
}

test(
  "a Stop refused between connections lists the still-running row again, and Desktop is told it is in the background",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // An earlier stop of its launch left its intent, and no word that the signal was sent.
        await intentLeftIn(old.dir);

        const reply = await scene.stop(row, "stop-uncertain");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "error" });
        // No `agy` is open and none was opened since: the list written with the refusal still holds the row.
        expect(listedNow(scene)).toContain(row);
        expect(endsOf(scene, row)).toEqual([]);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);

        const asked = await scene.control(
          "background-1",
          wireObject([
            ["subtype", "background_tasks"],
            ["tool_use_id", TASK],
          ]),
        );
        expect(recordField(recordField(asked, "response"), "response")).toEqual({ backgrounded: true });
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a carried row is stopped by its own record though its folder records more rows than were once listed, and the list after is every other row still carried",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        for (let index = 0; index < MANY_ROWS; index += 1) {
          old.noteRow?.({
            rowId: fillerRow(index),
            toolUseId: `item-${index}`,
            launchName: `item-${index}`,
            launch: undefined,
            taskType: "local_bash",
            isBackgrounded: true,
            description: "another command",
          });
        }
        await lose(scene, old);

        const reply = await scene.stop(row, "stop-many");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "success" });
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
        expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
        // The stopped row is listed no longer; every other carried row still is.
        const listed = listedNow(scene);
        expect(listed).not.toContain(row);
        expect(listed).toContain(fillerRow(0));
        expect(listed).toContain(fillerRow(MANY_ROWS - 1));
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

/** Delay only delivery of the real watch's result, so the retry sees the group's exit first. */
function heldWatch(carried: CarriedLaunches, release: Promise<void>): CarriedLaunches {
  return {
    ...carried,
    stop: async (id: string): ReturnType<CarriedLaunches["stop"]> => {
      const result = await carried.stop(id);
      if (result?.outcome === "pending" || result?.outcome === "uncertain") {
        return { ...result, ended: release.then(() => result.ended) };
      }
      return result;
    },
  };
}

test.each([
  {
    first: "pending",
    command: `trap '' TERM; ${SERVE}`,
    answer: expect.stringContaining("was asked to end"),
    end: expect.objectContaining({ subtype: "task_notification", status: "stopped" }),
  },
  {
    first: "uncertain",
    command: SERVE,
    answer: UNCERTAIN,
    end: expect.objectContaining({ subtype: "task_progress", summary: GONE }),
  },
])(
  "a retry finds a carried command gone before its $first Stop's watch: only a known signal earns one stopped notification",
  async ({ first, command, answer, end }) => {
    await inCarriedWorld(async (world) => {
      const translator = world.translator();
      const witness = translator.connect();
      const rowId = `acp-task-${crypto.randomUUID()}`;
      const shell = await world.serve(witness, { rowId, callId: "call-a", command });
      if (first === "uncertain") {
        await intentLeftIn(witness.dir);
      }
      // Keeping another row in the folder lets the watch finish even after the retry retires this one.
      const other = `acp-task-${crypto.randomUUID()}`;
      await world.serve(witness, { rowId: other, callId: "call-b" });
      witness.close();

      const release = Promise.withResolvers<void>();
      const carriedLaunches = heldWatch(translator.witnesses.carried, release.promise);
      const turnTimer = manualPipeTimer();
      const agy = createFakeAgy(() => ({ kind: "result", result: {} }));
      const { deps, emitted } = createSessionHarness({ argv: [], agy });
      const input = createLineStream();
      const running = runAcpSession({ ...deps, carriedLaunches, turnTimer }, input.iterable);
      const stop = async (): Promise<unknown> => {
        const index = repliesTo(emitted, "same-stop").length;
        input.push(stopLine("same-stop", rowId));
        await waitUntil(() => {
          answerStopQuestion({ emitted, send: input.push });
          return repliesTo(emitted, "same-stop").length > index;
        }, "the Stop's own reply");
        return recordField(repliesTo(emitted, "same-stop")[index], "response");
      };
      const endings = (): readonly JsonRecord[] => emitted.filter((line) => line.task_id === rowId);
      try {
        expect(await stop()).toMatchObject({ subtype: "error", error: answer });
        expect(endings()).toEqual([]);
        shell.kill("SIGKILL");
        await shell.exited;
        await untilGroupGone(process, shell.pid);
        expect(await stop()).toMatchObject({
          subtype: "error",
          error: "stop_task: the command is no longer running",
        });
        expect(endings()).toEqual([end]);
        expect(listedRowsOf(emitted)).toEqual([other]);

        release.resolve();
        await waitUntil(() => turnTimer.pending() > 0, "the first Stop's late settlement");
        turnTimer.advance(STOP_SETTLE_MS);
        await Bun.sleep(0);
        expect(endings()).toEqual([end]);
        expect(listedRowsOf(emitted)).toEqual([other]);
      } finally {
        release.resolve();
        input.end();
        await running;
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a carried command that ends after a Stop that may or may not have signalled it is told once that it no longer runs and leaves the list: it is sent nothing and is never called stopped",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // An earlier stop of its launch left its intent, and no word that the signal was sent.
        await intentLeftIn(old.dir);
        const reply = await scene.stop(row, "stop-uncertain");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "error", error: UNCERTAIN });
        await Bun.sleep(SETTLE_MS);
        // While it runs it was sent nothing, is told nothing, and stays listed.
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(saidOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).toContain(row);

        // It ends by no stop of this session's.
        shell.kill("SIGKILL");
        await shell.exited;
        await waitUntil(() => saidOf(scene, row).length > 0, "the row to say it no longer runs");
        expect(saidOf(scene, row)).toEqual([GONE]);
        expect(endsOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).not.toContain(row);
        expect(scene.logs.filter((line) => line.includes("stop_task settled"))).toHaveLength(1);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "what a carried command printed is still read by its task's name, and once more after its row ended",
  async () => {
    const asked: string[] = [];
    const readAgyTaskLog = (task: string): Promise<TaskPrinted> => {
      asked.push(task);
      return Promise.resolve({ tail: `look ${asked.length}`, bytes: PRINTED_BYTES });
    };
    await inReconnectScene(
      async (scene) => {
        const started: End[] = [];
        const outputOf = async (id: string, row: string): Promise<unknown> => {
          const request = wireObject([
            ["subtype", "get_task_output"],
            ["task_id", row],
          ]);
          return recordField(recordField(await scene.control(id, request), "response"), "response")?.output;
        };
        try {
          const { old, row } = await lostWithCommand(scene, started);
          await lose(scene, old);
          expect(await outputOf("output-1", row)).toBe("look 1");
          await scene.stop(row, "stop-1");
          expect(endsOf(scene, row).map((end) => end.status)).toEqual(["stopped"]);
          expect(await outputOf("output-2", row)).toBe("look 2");
          expect(asked).toEqual([TASK, TASK]);
        } finally {
          endEach(started);
        }
      },
      { deps: { readAgyTaskLog } },
    );
  },
  CARRIED_TEST_MS,
);
