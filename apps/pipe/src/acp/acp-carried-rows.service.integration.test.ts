import { afterAll, expect, test } from "bun:test";
import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { taskRowId, updateEnvelope } from "./_acp-fake.ts";
import {
  announcedCommand,
  commandCall,
  isProcessRunning,
  recorded,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned, waitFor } from "./_acp-owned-processes.ts";
import {
  COMMAND,
  CONVERSATION,
  inReconnectScene,
  OPEN_CALL,
  type ReconnectScene,
} from "./_acp-reconnect-scene.ts";
import { type Launched, startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * Desktop's rows for a command that outlived the `agy` it was started on, with nothing given in place of any part of
 * the path: the session, each connection's own witness, hook and shims, the real stop, and real shells. When the next
 * `agy` opens the row is shown again under the id it had, as what the system says of its command now; its Stop is
 * made on that command alone, or refused with the reason; and the command the new connection runs under the same
 * call and task ids is another row, which no Stop or end of the old one touches. What each case left running is asked
 * of the system (`isProcessRunning`).
 */

afterAll(endOwned);

/** The task `agy` makes of the call, which the hook announces at `STEP`: the same name on either connection. */
const TASK = `${CONVERSATION}/task-${STEP}`;
const CARRIED_TEST_MS = 30_000;

/** What `agy` says of the call once it has left the command running as the task it names. */
function backgroundedCall(): JsonRecord {
  const text = `Tool is running as a background task with task id: ${TASK}\nTask Description: ${COMMAND}`;
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: OPEN_CALL,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text } }],
  });
}

function rowsShownFor(scene: ReconnectScene, toolUseId: string): readonly unknown[] {
  return scene.emitted
    .filter((line) => line.subtype === "task_started" && line.tool_use_id === toolUseId)
    .map((line) => line.task_id);
}

function endsOf(scene: ReconnectScene, row: string): readonly JsonRecord[] {
  return scene.emitted.filter((line) => line.subtype === "task_notification" && line.task_id === row);
}

/** The rows Desktop was last told are running, as the frame's own text: a row is listed when its id is in it. */
function listedNow(scene: ReconnectScene): string {
  const last = scene.emitted.findLast((line) => line.subtype === "background_tasks_changed");
  return JSON.stringify(last?.tasks ?? []);
}

/** The connection's open call is run by a real shell and left running by `agy` as a task: the task's row. */
async function leftRunning(
  scene: ReconnectScene,
  how: { readonly witness: LaunchWitness; readonly started: End[]; readonly rows: number },
): Promise<{ readonly shell: Launched; readonly row: string }> {
  const line = await announcedCommand(how.witness, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
  const shell = startedUnder(how.witness, how.started, { command: line });
  await waitReady(shell);
  await recorded(how.witness, OPEN_CALL);
  await scene.agentSays(backgroundedCall());
  await waitUntil(() => new Set(rowsShownFor(scene, TASK)).size === how.rows, "the task's row");
  return { shell, row: taskRowId(scene.emitted, TASK) };
}

/** The first connection leaves a command running as a task, and its `agy` dies. */
async function lostWithCommand(
  scene: ReconnectScene,
  started: End[],
): Promise<{ readonly old: LaunchWitness; readonly shell: Launched; readonly row: string }> {
  await scene.leaveNextPromptOpen();
  scene.say("first");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first connection's call");
  const [old] = scene.witnesses;
  if (old === undefined) {
    throw new Error("the first connection has no witness");
  }
  const left = await leftRunning(scene, { witness: old, started, rows: 1 });
  return { old, ...left };
}

async function lose(scene: ReconnectScene, old: LaunchWitness): Promise<void> {
  scene.crashAgent(0);
  await waitFor(
    async () => !(await Bun.file(`${old.dir}/.agents/hooks.json`).exists()),
    "the dead connection's hook go",
    () => scene.isOver(),
  );
}

/** The conversation goes on in a second `agy`, whose turn is open on a call of the same id. */
async function reopened(scene: ReconnectScene): Promise<LaunchWitness> {
  scene.say("second");
  await waitUntil(() => scene.witnesses.length === 2, "the second connection");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 2, "the second connection's call");
  const [, next] = scene.witnesses;
  if (next === undefined) {
    throw new Error("the second connection has no witness");
  }
  return next;
}

test(
  "after agy is lost, a command still running has its row again, and its Stop ends it alone: never the one the new agy runs under the same ids",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // Losing its `agy` told Desktop nothing of the row, and signalled nothing.
        expect(endsOf(scene, row)).toEqual([]);
        expect(isProcessRunning(shell.pid)).toBe(true);
        const next = await reopened(scene);
        const later = await leftRunning(scene, { witness: next, started, rows: 2 });
        expect(later.row).not.toBe(row);
        // The old row was shown once more, under the id it had, and is listed with the new one.
        expect(rowsShownFor(scene, TASK)).toEqual([row, row, later.row]);
        expect(listedNow(scene)).toContain(row);
        expect(listedNow(scene)).toContain(later.row);
        expect(endsOf(scene, row)).toEqual([]);

        expect(await scene.stop(row)).toMatchObject({ response: { subtype: "success" } });
        // Success was said of an exit already seen, and of that command's alone.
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
        expect(await scene.stop(row, "stop-again")).toMatchObject({ response: { subtype: "error" } });
        // Nor does the id the two commands share name either of them: a Stop is of a row, never of a call or task.
        expect(await scene.stop(TASK, "stop-by-name")).toMatchObject({ response: { subtype: "error" } });
        expect(endsOf(scene, row)).toHaveLength(1);
        expect(endsOf(scene, later.row)).toEqual([]);
        expect(isProcessRunning(later.shell.pid)).toBe(true);

        expect(await scene.stop(later.row)).toMatchObject({ response: { subtype: "success" } });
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

        expect(await scene.stop(row)).toMatchObject({
          response: {
            subtype: "error",
            error: "stop_task: unknown, record from an older build, so nothing was stopped",
          },
        });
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

test(
  "after agy is lost, a command that ended with nobody to report it has its row ended once, as not reported: never as completed or failed",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        // The test's own end of it, while no `agy` is open to say how it ended.
        shell.kill("SIGKILL");
        await shell.exited;
        await reopened(scene);
        await waitUntil(() => endsOf(scene, row).length > 0, "the row's end");
        expect(endsOf(scene, row).map((line) => [line.status, line.summary])).toEqual([
          ["stopped", "No longer running; its outcome was not reported."],
        ]);
        expect(listedNow(scene)).not.toContain(row);
        expect(await scene.stop(row, "stop-ended")).toMatchObject({ response: { subtype: "error" } });
        expect(endsOf(scene, row)).toHaveLength(1);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
