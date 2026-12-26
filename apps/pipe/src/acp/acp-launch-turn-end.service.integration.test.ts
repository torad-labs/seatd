import { afterAll, expect, test } from "bun:test";
import { CARRIED_TEST_MS, endsOf, listedNow } from "./_acp-carried-rows-scene.ts";
import {
  broughtTo,
  errorOf,
  firstUseLaunched,
  openCallShown,
  recordedOf,
  SETTLE_MS,
  STOPPED,
  stopOf,
  turnEnded,
  witnessOf,
} from "./_acp-launch-reuse-scene.ts";
import {
  commandAllowedBySession,
  commandCall,
  isProcessRunning,
  recorded,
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

/*
 * A command whose turn ends over its open call before `agy` named its task, by an interrupt or by itself, takes by
 * its call's id only what the id held as the turn ended. `agy` may use the id again once the turn is over: its hook
 * then records the next use's launch under that id, and nothing recorded says which use a launch found there is of.
 * So a launch first read under the id after the turn's end is never that command's, on its connection, after its
 * `agy` is lost or in the session that resumes it; and a command whose own launch was recorded when its turn ended is
 * still stopped as itself. Through the real sessions, drawers, hook, shims, folders, leases and real shells: no
 * command but the one a Stop is of is ever signalled.
 */

afterAll(endOwned);

const UNIDENTIFIED = {
  subtype: "error",
  error:
    "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped; press Stop again to choose what happens to it",
};

/** The step `agy` uses the call's id again at, and the task it would make of that use: a name that is its alone. */
const NEXT_STEP = 9;
const NEXT_TASK = `${CONVERSATION}/task-${NEXT_STEP}`;

/** A Stop on the live connection is the matrix's; these reach the row through what the folder recorded of it. */
const OWN_LAUNCHES = [
  { ended: "was interrupted", stopReason: "cancelled", state: "detached" },
  { ended: "ended by itself", stopReason: "end_turn", state: "resumed" },
] as const;

/**
 * `agy` uses the call's id again in the next turn: its hook is asked at that use's own step, and a real shell runs
 * it.
 */ async function nextUseLaunched(scene: ReconnectScene, started: End[]): Promise<Launched> {
  const witness = witnessOf(scene);
  await scene.begin("go on");
  const call = { ...commandCall(OPEN_CALL, COMMAND, CONVERSATION), stepIdx: NEXT_STEP };
  const shell = startedUnder(witness, started, { command: await commandAllowedBySession(witness, call) });
  await waitReady(shell);
  await recorded(witness, NEXT_TASK);
  return shell;
}

test(
  "an interrupted command with no launch recorded is never given the launch its call's id finds afterwards: each Stop is refused, live and then detached, it stays listed, and the id's next use runs on",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const open = await openCallShown(scene);
        const witness = witnessOf(scene);
        // The turn ends over the call while no hook has announced it: its row stays shown.
        await turnEnded(scene, "cancelled");
        const next = await nextUseLaunched(scene, started);
        const recordedSince = await recordedOf(witness, open);

        // A refusal leaves the shell untouched, so it is stopped again once the connection is lost.
        for (const state of ["live", "detached"] as const) {
          const desktop = await broughtTo(state, scene, { witness, rows: [open] });
          expect(errorOf(await desktop.stop(open, `open-${state}`)), state).toEqual(UNIDENTIFIED);
          expect(endsOf(desktop, open), state).toEqual([]);
          expect(listedNow(desktop), state).toContain(open);
          await Bun.sleep(SETTLE_MS);
          expect(isProcessRunning(next.pid), state).toBe(true);

          expect(errorOf(await desktop.stop(open, `open-again-${state}`)), state).toEqual(UNIDENTIFIED);
          await Bun.sleep(SETTLE_MS);
          expect(isProcessRunning(next.pid), state).toBe(true);
          expect(next.signalCode, state).toBeNull();
        }
        // What the folder recorded of the row since the turn's end: a row no launch is looked up for.
        expect(recordedSince.launch).toBe("unnamed");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "when agy ends the turn by itself, the command stays listed until its launch is seen gone without a Stop or a report",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const row = await openCallShown(scene);
        const own = await firstUseLaunched(witnessOf(scene), started);
        await turnEnded(scene, "end_turn");
        expect(listedNow(scene)).toContain(row);
        expect(isProcessRunning(own.pid)).toBe(true);
        expect(scene.logs).toContainEqual(expect.stringContaining("outcome=turn_end_exit_unconfirmed"));

        // Only the test ends the shell. The watch can observe its exit, but cannot say how it ended.
        endEach(started);
        await own.exited;
        await waitFor(() => !listedNow(scene).includes(row), "the row to leave the list", scene.isOver);
        expect(endsOf(scene, row)).toEqual([]);
        expect(scene.logs).toContainEqual(expect.stringContaining("outcome=turn_end_exit_seen_by_watch"));
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test.each(OWN_LAUNCHES)(
  "a command whose own launch was recorded when its turn $ended is stopped as itself, its row $state: its own shell alone exits, and the id's next use runs on",
  async ({ stopReason, state }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const open = await openCallShown(scene);
        const witness = witnessOf(scene);
        // The hook announced the call and a real shell runs it; the turn then ends over it.
        const own = await firstUseLaunched(witness, started);
        await turnEnded(scene, stopReason);
        const next = await nextUseLaunched(scene, started);

        const desktop = await broughtTo(state, scene, { witness, rows: [open] });
        expect(await stopOf(desktop, { row: open, shell: own, requestId: "own" })).toEqual(STOPPED);
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(next.pid)).toBe(true);
        expect(next.signalCode).toBeNull();
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
