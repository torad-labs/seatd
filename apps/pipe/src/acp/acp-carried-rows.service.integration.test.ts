import { afterAll, expect, test } from "bun:test";
import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import {
  CARRIED_TEST_MS,
  callsLeftOf,
  endsOf,
  leftRunning,
  listedNow,
  lose,
  lostWithCommand,
  recordedRows,
  reopened,
  rowsShownFor,
  shownTimes,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene, OPEN_CALL } from "./_acp-reconnect-scene.ts";
import { cameTo } from "./_acp-stop-outcome.ts";
import { waitUntil } from "./_acp-wait.ts";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";

/*
 * Desktop's rows for a command that outlived the `agy` it was started on, with nothing given in place of any part of
 * the path: the session, each connection's own witness, hook and shims, the real stop, and real shells. When the next
 * `agy` opens the row is shown again under the id it had, as what the system says of its command now; its Stop is
 * made on that command alone, or refused with the reason; and the command the new connection runs under the same
 * call and task ids is another row, which no Stop or end of the old one touches. What each case left running is asked
 * of the system (`isProcessRunning`).
 */

afterAll(endOwned);

test(
  "after agy is lost, a command still running has its row again, and its Stop ends it alone: never the one the new agy runs under the same ids",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        // The call's row ended when `agy` left the command running, and was retired alone: the task's is recorded.
        expect(await recordedRows(old)).toEqual([row]);
        await lose(scene, old);
        // Losing its `agy` told Desktop nothing of the row, and signalled nothing.
        expect(endsOf(scene, row)).toEqual([]);
        expect(isProcessRunning(shell.pid)).toBe(true);
        const next = await reopened(scene);
        const later = await leftRunning(scene, { witness: next, started, rows: 2 });
        expect(later.row).not.toBe(row);
        // The old row was shown once more, under the id it had and naming its call, and is listed with the new one.
        expect(rowsShownFor(scene, TASK)).toEqual([row, row, later.row]);
        expect(callsLeftOf(scene, row)).toEqual([OPEN_CALL, OPEN_CALL]);
        // The new `agy` made its call under the same id. Desktop holds the old row under it, so the new one's is another.
        expect(callsLeftOf(scene, later.row)).not.toContain(OPEN_CALL);
        expect(listedNow(scene)).toContain(row);
        expect(listedNow(scene)).toContain(later.row);
        expect(endsOf(scene, row)).toEqual([]);

        expect(await scene.stop(row)).toMatchObject(cameTo("stopped"));
        // The Stop was said to have ended it of an exit already seen, and of that command's alone.
        expect(isProcessRunning(shell.pid)).toBe(false);
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
        expect(isProcessRunning(later.shell.pid)).toBe(true);
        expect(endsOf(scene, row).map((line) => [line.status, line.summary])).toEqual([
          ["stopped", "Stopped"],
        ]);
        expect(endsOf(scene, later.row)).toEqual([]);
        expect(listedNow(scene)).not.toContain(row);
        expect(listedNow(scene)).toContain(later.row);
        // The row is over: a second Stop of it finds no task, and still reaches nothing.
        expect(await scene.stop(row, "stop-again")).toMatchObject(cameTo("not_found"));
        // Nor does the id the two commands share name either of them: a Stop is of a row, never of a call or task.
        expect(await scene.stop(TASK, "stop-by-name")).toMatchObject(cameTo("not_found"));
        expect(endsOf(scene, row)).toHaveLength(1);
        expect(endsOf(scene, later.row)).toEqual([]);
        expect(isProcessRunning(later.shell.pid)).toBe(true);

        expect(await scene.stop(later.row)).toMatchObject(cameTo("stopped"));
        await later.shell.exited;
        expect(later.shell.signalCode).toBe("SIGTERM");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "after the session is resumed by another translator, a command still running has its row again under its call, which no call made since is told under",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);

        // The translator that takes the session over drew none of its rows: the row's record is all it has of it.
        const resumed = await scene.resumed();
        await resumed.begin("go on");
        await waitUntil(() => shownTimes(resumed, row) > 0, "the row shown by the resumed session");
        expect([...new Set(callsLeftOf(resumed, row))]).toEqual([OPEN_CALL]);
        expect(endsOf(resumed, row)).toEqual([]);
        expect(isProcessRunning(shell.pid)).toBe(true);

        // The resumed `agy` knows nothing of the ids used before it, and runs a command under the same ones. What
        // Desktop is told a call is stays unique across the resume: the new command's row is under a call of its own.
        const next = resumed.witnesses.at(-1);
        if (next === undefined) {
          throw new Error("the resumed session's connection has no witness");
        }
        // The resumed session drew no call the old row could be read as the task of: the new one is the task's only row.
        const later = await leftRunning(resumed, { witness: next, started, rows: 1 });
        expect(later.row).not.toBe(row);
        expect(callsLeftOf(resumed, later.row)).not.toContain(OPEN_CALL);

        // So a Stop of the old command is read as its own, and reaches it alone.
        expect(await resumed.stop(row)).toMatchObject(cameTo("stopped"));
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
        expect(endsOf(resumed, row).map((line) => line.status)).toEqual(["stopped"]);
        expect(isProcessRunning(later.shell.pid)).toBe(true);
        expect(endsOf(resumed, later.row)).toEqual([]);

        expect(await resumed.stop(later.row)).toMatchObject(cameTo("stopped"));
        await later.shell.exited;
        expect(later.shell.signalCode).toBe("SIGTERM");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "after agy is lost, a command an older build recorded has its row again saying its state is unknown, and its Stop is refused so: nothing is signalled or ended",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        const record = readLaunchRecordSync(old.dir, OPEN_CALL);
        if (record === undefined || record === "ambiguous") {
          throw new Error("no launch is recorded for the call");
        }
        const launch = launchIdentityOf(record.arrivals);
        if (launch.kind !== "one") {
          throw new Error("the call's launch names no one shell");
        }
        // The very shell, as the shim of an earlier build recorded it: its pid and start, with no version.
        await Bun.write(`${old.dir}/launches/${record.token}`, `${launch.pid} ${launch.start}\n`);
        await lose(scene, old);
        await reopened(scene);
        const words = "State unknown: its record is from an older build, so it could not be verified.";
        await waitUntil(
          () => scene.emitted.some((line) => line.subtype === "task_progress" && line.task_id === row),
          "what the row says of its command",
        );
        expect(
          scene.emitted
            .filter((line) => line.subtype === "task_progress" && line.task_id === row)
            .map((line) => line.summary),
        ).toEqual([words]);
        expect(rowsShownFor(scene, TASK)).toEqual([row, row]);
        expect(listedNow(scene)).toContain(row);

        expect(await scene.stop(row)).toMatchObject(cameTo("unversioned"));
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(endsOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).toContain(row);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
