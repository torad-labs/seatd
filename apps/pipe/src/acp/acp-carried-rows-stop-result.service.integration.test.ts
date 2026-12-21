import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  lose,
  lostWithCommand,
  reopened,
  saidOf,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { ownGroup } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned, waitFor } from "./_acp-owned-processes.ts";
import { inReconnectScene, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { untilGroupGone } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What a carried row says of its end when a Stop made on the connection that recorded it had signalled its command,
 * that connection was lost, and the command then exited with nobody left to say how (`CarriedRowRecord.stop`). A
 * failure `agy` reported after the signal, and the connection accepted, is kept with the row and told as failed. With
 * no result accepted, the row says its outcome is not available here. Neither is told as stopped: a Stop's press
 * alone never says that.
 */

afterAll(endOwned);

/** Says each stop signal it is sent, and goes on: the Stop stays pending. */
const OUTLIVES_STOP = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
const UNAVAILABLE =
  "No longer running; an earlier Stop signalled it, and its outcome is not available on this connection.";
const FAILED_AFTER_STOP = "agy reported it failed after an earlier Stop signalled it.";

/** What the row's record keeps of a Stop of its command, once it keeps `stop`. */
async function recordedStop(
  scene: ReconnectScene,
  witness: LaunchWitness,
  row: string,
  stop: string,
): Promise<void> {
  await waitFor(
    async () => (await Bun.file(`${witness.dir}/rows/${row}.json`).text()).includes(`"stop":"${stop}"`),
    `the row's record keep the Stop as ${stop}`,
    () => scene.isOver(),
  );
}

/** The command is signalled by a Stop of this connection and outlives it: the row stays listed, its Stop pending. */
async function stoppedPending(
  scene: ReconnectScene,
  started: End[],
): Promise<{
  readonly old: LaunchWitness;
  readonly row: string;
  kill(): Promise<void>;
  readonly reply: unknown;
}> {
  const { old, shell, row } = await lostWithCommand(scene, started, { commandIn: () => OUTLIVES_STOP });
  const reply = await scene.stop(row, "stop-pending");
  const endGroup = ownGroup(process, shell);
  // The whole group, and not its leader alone, is gone before the next connection looks: a child of the job's loop
  // left running would leave it a command that may still run.
  const kill = async (): Promise<void> => {
    endGroup();
    await shell.exited;
    await untilGroupGone(process, shell.pid);
  };
  return { old, row, kill, reply };
}

test(
  "a failure agy reported after a Stop signalled the command is kept across the lost connection, and the row ends as failed, never as stopped",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, row, kill, reply } = await stoppedPending(scene, started);
        expect(reply).toMatchObject({ response: { subtype: "error" } });
        expect(listedNow(scene)).toContain(row);
        scene.transcriptSays({
          kind: "wakeup_message",
          sender: TASK,
          taskId: TASK,
          status: "failed",
          summary: "exit 1",
        });
        await recordedStop(scene, old, row, "failed");
        // The command runs on, so the row was not ended by that failure alone.
        expect(endsOf(scene, row)).toEqual([]);
        await lose(scene, old);
        await kill();
        await reopened(scene);
        await waitUntil(() => endsOf(scene, row).length > 0, "the row's end");
        expect(endsOf(scene, row).map((line) => [line.status, line.summary])).toEqual([
          ["failed", FAILED_AFTER_STOP],
        ]);
        expect(saidOf(scene, row)).not.toContain(UNAVAILABLE);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a failure kept across the lost connection is how the row ends even when a Stop pressed after the handoff joins the earlier signal",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, row, kill } = await stoppedPending(scene, started);
        scene.transcriptSays({
          kind: "wakeup_message",
          sender: TASK,
          taskId: TASK,
          status: "failed",
          summary: "exit 1",
        });
        await recordedStop(scene, old, row, "failed");
        await lose(scene, old);
        await reopened(scene);
        // The signal was sent before the handoff: this Stop joins it, and sends nothing more.
        expect(await scene.stop(row, "stop-again")).toMatchObject({ response: { subtype: "error" } });
        await kill();
        await waitUntil(() => endsOf(scene, row).length > 0, "the row's end");
        expect(endsOf(scene, row).map((line) => [line.status, line.summary])).toEqual([
          ["failed", FAILED_AFTER_STOP],
        ]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a command a Stop signalled, whose connection was lost before any result of it, says its outcome is not available, and is told no terminal status",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, row, kill, reply } = await stoppedPending(scene, started);
        expect(reply).toMatchObject({ response: { subtype: "error" } });
        await recordedStop(scene, old, row, "signalled");
        await lose(scene, old);
        await kill();
        await reopened(scene);
        await waitUntil(() => saidOf(scene, row).includes(UNAVAILABLE), "what the row says of its command");
        await waitUntil(() => !listedNow(scene).includes(row), "the row leave the list");
        expect(endsOf(scene, row)).toEqual([]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
