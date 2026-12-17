import { afterAll, expect, test } from "bun:test";
import {
  backgroundedCall,
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  rowsShownFor,
  saidOf,
  shownTimes,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import { isProcessRunning, ownLaunched, waitReady } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { COMMAND, inReconnectScene, OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import type { Launched } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * What Desktop is told of a command whose connection had no witness, once that connection's `agy` is lost. Nothing
 * was recorded of the command, so nothing of it can be verified; and its row is not dropped for that. It stays
 * listed, says on the next `agy` that its state is not known, and its Stop is refused as one of no recorded launch,
 * with no `agy` open and on the next one. Through the real session, drawer and connections of a translator that
 * witnesses no launch (`--acp-launch-witness=off`), and a real shell that nothing ever signals.
 */

afterAll(endOwned);

/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 400;
const UNIDENTIFIED = {
  subtype: "error",
  error: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
};
const NOT_RECORDED = "State unknown: its launch was not recorded, so it could not be verified.";
const LOST = "The connection to the agent closed unexpectedly.";

function errorOf(reply: JsonRecord | undefined): unknown {
  const response = recordField(reply, "response");
  return { subtype: response?.subtype, error: response?.error };
}

/** The command, run by a real shell of the test's own: no hook announced it and no shim saw it start. */
function served(started: End[]): Launched {
  const child = Bun.spawn(["bash", "-c", COMMAND], {
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  started.push(ownLaunched(child, true));
  return child;
}

/** The first connection, which has no witness, leaves a command running as a task, and its `agy` dies. */
async function lostUnwitnessed(
  scene: ReconnectScene,
  started: End[],
): Promise<{ readonly row: string; readonly shell: Launched }> {
  await scene.leaveNextPromptOpen();
  scene.say("first");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the first connection's call");
  const shell = served(started);
  await waitReady(shell);
  await scene.agentSays(backgroundedCall());
  await waitUntil(() => rowsShownFor(scene, TASK).length === 1, "the task's row");
  const row = taskRowId(scene.emitted, TASK);
  scene.crashAgent(0);
  await waitUntil(() => scene.emitted.some((line) => JSON.stringify(line).includes(LOST)), "the agy be lost");
  return { row, shell };
}

test(
  "a command of a connection that has no witness is not dropped when its agy is lost: its row stays listed, says on the next agy that its state is not known, and its Stop is refused as one of no recorded launch, between connections and on the next",
  async () => {
    await inReconnectScene(
      async (scene) => {
        const started: End[] = [];
        try {
          const { row, shell } = await lostUnwitnessed(scene, started);
          const detached = {
            stop: errorOf(await scene.stop(row, "detached")),
            isListed: listedNow(scene).includes(row),
          };
          scene.say("second");
          await waitUntil(() => scene.agentsStarted() === 2, "the second agy");
          await waitUntil(() => saidOf(scene, row).length > 0, "the row to say what is known of it");
          const stop = errorOf(await scene.stop(row, "reopened"));
          await Bun.sleep(SETTLE_MS);

          expect({
            witnesses: scene.witnesses.length,
            detached,
            said: saidOf(scene, row),
            shown: shownTimes(scene, row),
            stop,
            isListed: listedNow(scene).includes(row),
            ends: endsOf(scene, row),
            isRunning: isProcessRunning(shell.pid),
          }).toEqual({
            witnesses: 0,
            detached: { stop: UNIDENTIFIED, isListed: true },
            said: [NOT_RECORDED],
            shown: 2,
            stop: UNIDENTIFIED,
            isListed: true,
            ends: [],
            isRunning: true,
          });
        } finally {
          endEach(started);
        }
      },
      { isOff: true },
    );
  },
  CARRIED_TEST_MS,
);
