import { afterAll, expect, test } from "bun:test";
import {
  backgroundedCall,
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  rowsShownFor,
  TASK,
} from "./_acp-carried-rows-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import {
  broughtTo,
  errorOf,
  firstUseLaunched,
  namedWithNoLaunch,
  otherCallRunAndEnded,
  type RowState,
  recordedOf,
  SETTLE_MS,
  STOPPED,
  stopOf,
  witnessOf,
} from "./_acp-launch-reuse-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene, OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * A call still waiting for its launch is given one only as the call it is, never as the task `agy` named it. `agy`
 * may name two calls' tasks alike: when the one launch recorded under that name is the other call's, and that call's
 * own row is gone, the name finds a command the waiting call never launched. The waiting call's row is recorded under
 * the call's own id, which the hook records a launch with for that call alone, so what a later translator finds for
 * it is its own launch or none. Through the real sessions, drawers, hook, shims, folders, leases and real shells: the
 * waiting row's Stop is refused on its connection, after its `agy` is lost and in the session that resumes it, while
 * the other call's shell runs on; and once the waiting call's own launch is recorded, its Stop ends that shell alone.
 */

afterAll(endOwned);

const UNIDENTIFIED = {
  subtype: "error",
  error: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
};

const DISPUTED = {
  subtype: "error",
  error: "stop_task: more than one command could belong to this task, so nothing was stopped",
};

/**
 * How the waiting row's Stop is refused, by where the row is. On its own connection the task's name is still asked,
 * and finds a launch the other call holds: a launch two invocations lay claim to is nobody's. After the connection
 * the row is known by its call's id alone, which no launch is recorded under.
 */
const REFUSALS: readonly { readonly state: RowState; readonly refusal: typeof UNIDENTIFIED }[] = [
  { state: "live", refusal: DISPUTED },
  { state: "detached", refusal: UNIDENTIFIED },
  { state: "resumed", refusal: UNIDENTIFIED },
];

/** The rows after their connection is lost: held by the translator that lost it, or shown by the session resumed. */
const LOST_STATES: readonly RowState[] = ["detached", "resumed"];

/** The connection's turn is left open on its call, whose row Desktop is shown: answers that row. */
async function openCallShown(scene: ReconnectScene): Promise<string> {
  await scene.leaveNextPromptOpen();
  scene.say("first");
  await waitUntil(() => rowsShownFor(scene, OPEN_CALL).length === 1, "the open call's row");
  return taskRowId(scene.emitted, OPEN_CALL);
}

test.each(REFUSALS)(
  "a call waiting for its launch, named as the task another call's launch is then recorded under, is never given that launch, its row $state: its Stop is refused each time, and the other call's shell runs on",
  async ({ state, refusal }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        await openCallShown(scene);
        const witness = witnessOf(scene);
        // `agy` answers the call as left running as the task of its step. No hook has announced the call.
        const waiting = await namedWithNoLaunch(scene);
        const recorded = await recordedOf(witness, waiting);
        // Another call is then announced at that very step, runs, and is reported done while its shell runs on: the
        // one launch recorded under the task's name is that call's, and that call's own row is gone.
        const other = await otherCallRunAndEnded(scene, started);

        const desktop = await broughtTo(state, scene, { witness, rows: [waiting] });
        expect(errorOf(await desktop.stop(waiting, "waiting"))).toEqual(refusal);
        expect(endsOf(desktop, waiting)).toEqual([]);
        expect(listedNow(desktop)).toContain(waiting);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(other.pid)).toBe(true);

        // Asked again, with nothing new recorded: the refusal stands, and nothing is signalled.
        expect(errorOf(await desktop.stop(waiting, "waiting-again"))).toEqual(refusal);
        expect(listedNow(desktop)).toContain(waiting);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(other.pid)).toBe(true);
        // What the folder recorded of the row while it waited: its call's own id, and no task's name.
        expect(recorded).toEqual({ launchName: OPEN_CALL, launch: "pending" });
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each(LOST_STATES)(
  "a waiting call whose own launch is recorded before its connection is lost, with no word of the call after, is stopped as itself, its row %s: its own shell alone exits, though its task's name is another call's too",
  async (state) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        await openCallShown(scene);
        const witness = witnessOf(scene);
        const waiting = await namedWithNoLaunch(scene);
        const other = await otherCallRunAndEnded(scene, started);
        // The hook is then asked about the waiting call itself, and a real shell runs it: a launch recorded with
        // this call's id, at the step both calls were announced at. `agy` says nothing more of the call.
        const own = await firstUseLaunched(witness, started);

        const desktop = await broughtTo(state, scene, { witness, rows: [waiting] });
        expect(await stopOf(desktop, { row: waiting, shell: own, requestId: "own" })).toEqual(STOPPED);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(other.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a call named as a task whose launch was already recorded for another call is shown no task, on its connection or after it: nothing of it is left to stop, and the other call's shell runs on",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const callRow = await openCallShown(scene);
        const witness = witnessOf(scene);
        // The other call's launch is recorded first, under the task's name; the open call is then answered as left
        // running as that task. The name is the other call's by the witness's own word.
        const other = await otherCallRunAndEnded(scene, started);
        await scene.agentSays(backgroundedCall());
        await waitUntil(() => endsOf(scene, callRow).length === 1, "the later call's reported end");
        expect(rowsShownFor(scene, TASK)).toEqual([]);
        await waitUntil(() => !listedNow(scene).includes(callRow), "the ended call leave the list");

        const desktop = await broughtTo("detached", scene, { witness, rows: [] });
        expect(rowsShownFor(desktop, TASK)).toEqual([]);
        expect(listedNow(desktop)).not.toContain(callRow);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(other.pid)).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
